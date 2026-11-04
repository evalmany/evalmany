"""Rubric and classifier judges with strict reply parsing."""

from __future__ import annotations

import asyncio
import inspect
import json
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from trialkit.core import EvalCase, InfrastructureError, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.errors import misuse
from trialkit.core.jsontext import json_text
from trialkit.core.util import describe_value, error_message, sha256_hex

from ._model import ModelClient, ModelMessage, ModelReply, ModelRequest
from ._templates import (
    JudgeTemplate,
    classifier_v1,
    classifier_v2,
    has_context,
    load_template,
    render,
    rubric_v1,
    rubric_v2,
    trajectory_v1,
)
from ._trajectory import trajectory_text

_FENCE = re.compile(r"^```json[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*```$")


def _bad_constant(value: str) -> Any:
    raise ValueError(f"invalid JSON constant {value}")


def _fields(reply: ModelReply, names: tuple[str, str]) -> dict[str, Any]:
    if isinstance(reply.json, dict):
        data = reply.json
    else:
        text = reply.text.strip() if isinstance(reply.text, str) else ""
        match = _FENCE.fullmatch(text)
        try:
            data = json.loads(match.group(1) if match else text, parse_constant=_bad_constant)
        except (ValueError, TypeError) as error:
            raise InfrastructureError(
                f"judge reply unreadable: the reply is not valid JSON: {describe_value(text)}"
            ) from error
        if not isinstance(data, dict):
            raise InfrastructureError(
                f"judge reply unreadable: the reply is not a JSON object: {describe_value(text)}"
            )
    missing = [key for key in names if key not in data]
    extra = [key for key in data if key not in names]
    if missing:
        fields = ", ".join(describe_value(key) for key in missing)
        noun = "field" if len(missing) == 1 else "fields"
        raise InfrastructureError(f"judge reply unreadable: missing {noun} {fields}")
    if extra:
        fields = ", ".join(describe_value(key) for key in extra)
        noun = "field" if len(extra) == 1 else "fields"
        raise InfrastructureError(f"judge reply unreadable: unexpected {noun} {fields}")
    if not isinstance(data["reason"], str):
        raise InfrastructureError(
            'judge reply unreadable: "reason" must be a string, got '
            f"{describe_value(data['reason'])}"
        )
    return data


def _read(
    reply: ModelReply, choices: Mapping[str, float] | None, pass_label: Callable[[str], bool] | None
) -> tuple[float, bool, str, str | None]:
    if choices is None:
        data = _fields(reply, ("reason", "pass"))
        passed = data["pass"]
        if not isinstance(passed, bool):
            raise InfrastructureError(
                f'judge reply unreadable: "pass" must be a boolean, got {describe_value(passed)}'
            )
        return int(passed), passed, data["reason"], None
    data = _fields(reply, ("reason", "label"))
    label = data["label"]
    if not isinstance(label, str) or label not in choices:
        labels = ", ".join(describe_value(key) for key in choices)
        raise InfrastructureError(
            f'judge reply unreadable: "label" must be one of {labels}, got {describe_value(label)}'
        )
    value = choices[label]
    passed = pass_label(label) if pass_label is not None else value >= 0.5
    return value, passed, data["reason"], label


def _as_text(value: Any) -> str:
    if isinstance(value, str):
        return value
    try:
        return json_text(value)
    except (ValueError, TypeError):
        return str(value)


def _picked(name: str, key: str, value: Any, case_id: str) -> str:
    if value is None:
        raise misuse(TypeError(f"{name}: the {key} picker returned None for case {case_id}"))
    if not isinstance(value, str):
        raise misuse(
            TypeError(
                f"{name}: the {key} picker must return a string for case {case_id}, "
                f"got {describe_value(value)}"
            )
        )
    return value


@dataclass(frozen=True, slots=True)
class _Options:
    judge: str
    name: str
    model: ModelClient
    rubric: str
    template: JudgeTemplate
    input: Callable[[Any], str] | None
    output: Callable[[Any], str] | None
    context: Callable[[EvalCase[Any, Any], Any], str] | None
    expected: str | Callable[[Any], str] | None
    temperature: float | None
    choices: Mapping[str, float] | None
    pass_label: Callable[[str], bool] | None


def _make(options: _Options) -> Scorer[Any, Any, Any]:
    name, template = options.judge, load_template(options.template)
    if not isinstance(options.rubric, str) or not options.rubric.strip():
        raise TypeError(
            f"{name}: rubric must be a non-empty string, got {describe_value(options.rubric)}"
        )
    if not isinstance(options.name, str):
        raise TypeError(f"{name}: name must be a string")
    if not isinstance(getattr(options.model, "id", None), str) or not callable(
        getattr(options.model, "generate", None)
    ):
        raise TypeError(f"{name}: model must be a ModelClient")
    for key in ("input", "output", "context", "pass_label"):
        value = getattr(options, key)
        if value is not None and not callable(value):
            raise TypeError(f"{name}: {key} must be a function, got {describe_value(value)}")
    if (
        options.expected is not None
        and not isinstance(options.expected, str)
        and not callable(options.expected)
    ):
        raise TypeError(f"{name}: expected must be a string or a function")
    temperature = options.temperature
    if temperature is not None and (
        isinstance(temperature, bool)
        or not isinstance(temperature, int | float)
        or not 0 <= temperature <= 2
    ):
        raise ValueError(
            f"{name}: temperature must be a number from 0 to 2, got {describe_value(temperature)}"
        )
    if has_context(template) != (options.context is not None):
        raise TypeError(
            f"{name}: template {template.id}@{template.version} and context option "
            "must both have {{context}}"
        )
    kind = "verdict" if options.choices is None else "choice"
    if template.output != kind:
        raise TypeError(
            f'{name}: template {template.id}@{template.version} has output "{template.output}", '
            f'but {name} needs "{kind}"'
        )
    version = f"{template.id}@{template.version}"
    # A judge grades many cases with the same system prompt, so one slot is enough.
    last_system: str | None = None
    last_hash = ""

    @scorer(name=options.name, version=version)
    async def evaluate(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        nonlocal last_system, last_hash
        reference: Any = options.expected
        if callable(reference):
            reference = (
                _picked(name, "expected", reference(case.expected), case.id)
                if case.expected is not None
                else None
            )
        elif reference is None:
            reference = case.expected if isinstance(case.expected, str) else None
        input_text = (
            _picked(name, "input", options.input(case.input), case.id)
            if options.input
            else _as_text(case.input)
        )
        output_text = (
            _picked(name, "output", options.output(raw), case.id)
            if options.output
            else _as_text(raw)
        )
        values = {
            "rubric": options.rubric,
            "input": input_text,
            "output": output_text,
            "expected": reference if reference is not None else "(none)",
        }
        if options.context:
            values["context"] = _picked(name, "context", options.context(case, raw), case.id)
        if options.choices is not None:
            values["choices"] = "\n".join(f"- {json_text(label)}" for label in options.choices)
        system, user = render(template, values)
        request = ModelRequest(
            messages=(ModelMessage("system", system), ModelMessage("user", user)),
            json_schema={"name": template.id, "schema": template.schema},
            temperature=temperature,
        )
        try:
            reply = await options.model.generate(request)
        except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
            raise
        except BaseException as error:
            raise InfrastructureError(f"judge model call failed: {error_message(error)}") from error
        if reply.usage is not None:
            ctx.add_usage(**reply.usage)
        value, passed, reason, label = _read(reply, options.choices, options.pass_label)
        if system != last_system:
            last_hash = "sha256:" + sha256_hex(system)
            last_system = system
        prompt_hash = last_hash
        data: dict[str, Any] = {
            "judge": {
                "model": options.model.id,
                "replyModel": reply.model,
                "template": version,
                "promptHash": prompt_hash,
            }
        }
        if label is not None:
            data["label"] = label
        return ScoreValue(value, passed, reason, data)

    return evaluate


def rubric_judge(  # noqa: PLR0913 - documented options
    *,
    model: ModelClient,
    rubric: str,
    name: str = "rubric",
    template: JudgeTemplate | None = None,
    input: Callable[[Any], str] | None = None,
    output: Callable[[Any], str] | None = None,
    context: Callable[[EvalCase[Any, Any], Any], str] | None = None,
    expected: str | Callable[[Any], str] | None = None,
    temperature: float | None = None,
) -> Scorer[Any, Any, Any]:
    selected = template or (rubric_v2 if context is not None else rubric_v1)
    return _make(
        _Options(
            "rubric_judge",
            name,
            model,
            rubric,
            selected,
            input,
            output,
            context,
            expected,
            temperature,
            None,
            None,
        )
    )


def trajectory_judge(
    *,
    model: ModelClient,
    rubric: str,
    name: str = "trajectory",
    expected: str | Callable[[Any], str] | None = None,
    temperature: float | None = None,
) -> Scorer[Any, Any, Any]:
    """Grade the ordered recorded trajectory through the strict rubric verdict pipeline."""
    if not isinstance(name, str) or name == "":
        raise TypeError(
            f"trajectory_judge: name must be a non-empty string, got {describe_value(name)}"
        )
    judge = _make(
        _Options(
            "trajectory_judge",
            name,
            model,
            rubric,
            trajectory_v1,
            None,
            None,
            None,
            expected,
            temperature,
            None,
            None,
        )
    )

    @scorer(name=judge.name, version=judge.version)
    async def evaluate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        result = judge.score(case, trajectory_text(name, ctx.spans), ctx)
        return await result if inspect.isawaitable(result) else result

    return evaluate


def classifier_judge(  # noqa: PLR0913 - documented options
    *,
    model: ModelClient,
    rubric: str,
    choices: Mapping[str, float],
    name: str = "classifier",
    template: JudgeTemplate | None = None,
    input: Callable[[Any], str] | None = None,
    output: Callable[[Any], str] | None = None,
    context: Callable[[EvalCase[Any, Any], Any], str] | None = None,
    expected: str | Callable[[Any], str] | None = None,
    temperature: float | None = None,
    pass_label: Callable[[str], bool] | None = None,
) -> Scorer[Any, Any, Any]:
    if not isinstance(choices, Mapping) or not choices:
        raise TypeError("classifier_judge: choices needs at least one label")
    for label, value in choices.items():
        if (
            not isinstance(label, str)
            or isinstance(value, bool)
            or not isinstance(value, int | float)
            or not 0 <= value <= 1
        ):
            raise ValueError(
                f"classifier_judge: the score of {describe_value(label)} must be from 0 to 1, "
                f"got {describe_value(value)}"
            )
    selected = template or (classifier_v2 if context is not None else classifier_v1)
    return _make(
        _Options(
            "classifier_judge",
            name,
            model,
            rubric,
            selected,
            input,
            output,
            context,
            expected,
            temperature,
            dict(choices),
            pass_label,
        )
    )
