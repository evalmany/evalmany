"""Rubric and classifier judges with strict reply parsing."""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Callable, Mapping
from typing import Any

from trialkit.core import EvalCase, InfrastructureError, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.errors import misuse
from trialkit.core.util import canonical_json, describe_value, error_message, sha256_hex, trim_text

from ._frozen import freeze
from ._judge_options import (
    Options,
    check_contract,
    check_options,
    read_choices,
    resolve_pass_by_label,
)
from ._model import ModelClient, ModelMessage, ModelReply, ModelRequest
from ._reply import fields_problem, read_object, reply_unreadable
from ._templates import (
    JudgeTemplate,
    classifier_v1,
    classifier_v2,
    load_template,
    render,
    rubric_v1,
    rubric_v2,
    trajectory_v1,
)
from ._trajectory import trajectory_text

# How the text of a non-string input or output comes about when the judge has no picker for it. The
# judge records it in its settings, so that a change of the rule shows in `settingsHash`.
_EVIDENCE = "canonical-json"


def _fields(reply: ModelReply, names: tuple[str, str]) -> dict[str, Any]:
    data = read_object(reply, "judge")
    problem = fields_problem(data, names)
    if problem is not None:
        raise reply_unreadable("judge", problem)
    if not isinstance(data["reason"], str):
        raise InfrastructureError(
            'judge reply unreadable: "reason" must be a string, got '
            f"{describe_value(data['reason'])}"
        )
    return data


def _read(
    reply: ModelReply,
    choices: Mapping[str, float] | None,
    pass_by_label: Mapping[str, bool] | None,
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
    passed = pass_by_label[label] if pass_by_label is not None else value >= 0.5
    return value, passed, data["reason"], label


def _default_text(name: str, key: str, value: Any, case_id: str) -> str:
    if isinstance(value, str):
        return value
    try:
        if value is None:
            raise TypeError("the value is absent")
        return canonical_json(value)
    except (ValueError, TypeError, RecursionError) as error:
        raise misuse(
            TypeError(
                f"{name}: cannot render the {key} for case {case_id}; add an explicit {key} picker"
            )
        ) from error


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


def _reference(options: Options, template: JudgeTemplate, case: EvalCase[Any, Any]) -> str | None:
    reference = options.expected
    if callable(reference):
        value = (
            _picked(options.judge, "expected", reference(case.expected), case.id)
            if case.expected is not None
            else None
        )
    elif reference is None:
        value = case.expected if isinstance(case.expected, str) else None
    else:
        value = reference
    if "expected" in template.requires and (value is None or not trim_text(value)):
        raise misuse(
            TypeError(
                f"{options.judge}: template {template.id}@{template.version} "
                f"requires a nonblank expected reference for case {case.id}"
            )
        )
    return value


def _prompt(
    options: Options, template: JudgeTemplate, case: EvalCase[Any, Any], raw: Any
) -> tuple[str, str]:
    reference = _reference(options, template, case)
    values = {
        "rubric": options.rubric,
        "expected": reference if reference is not None else "(none)",
    }
    for key, value, picker in (
        ("input", case.input, options.input),
        ("output", raw, options.output),
    ):
        values[key] = (
            _picked(options.judge, key, picker(value), case.id)
            if picker is not None
            else _default_text(options.judge, key, value, case.id)
        )
    if options.context is not None:
        values["context"] = _picked(options.judge, "context", options.context(case, raw), case.id)
    if options.choices is not None:
        values["choices"] = "\n".join(f"- {canonical_json(label)}" for label in options.choices)
    return render(template, values)


async def _ask(model: ModelClient, request: ModelRequest) -> ModelReply:
    try:
        return await model.generate(request)
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        raise InfrastructureError(f"judge model call failed: {error_message(error)}") from error


def _settings(options: Options, pass_by_label: Mapping[str, bool] | None) -> dict[str, Any]:
    settings: dict[str, Any] = {"temperature": options.temperature, "evidence": _EVIDENCE}
    if options.choices is not None:
        settings["choices"] = dict(options.choices)
        settings["passByLabel"] = pass_by_label
    return freeze(settings)


def _make(options: Options) -> Scorer[Any, Any, Any]:
    template = load_template(options.template)
    check_options(options)
    check_contract(options, template)
    pass_by_label = resolve_pass_by_label(options)
    settings = _settings(options, pass_by_label)
    settings_hash = "sha256:" + sha256_hex(canonical_json(settings))
    version = f"{template.id}@{template.version}"
    last_system: str | None = None
    last_hash = ""

    @scorer(name=options.name, version=version)
    async def evaluate(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        nonlocal last_system, last_hash
        system, user = _prompt(options, template, case, raw)
        reply = await _ask(
            options.model,
            ModelRequest(
                messages=(ModelMessage("system", system), ModelMessage("user", user)),
                json_schema={"name": template.id, "schema": template.schema},
                temperature=options.temperature,
            ),
        )
        if reply.usage is not None:
            ctx.add_usage(**reply.usage)
        value, passed, reason, label = _read(reply, options.choices, pass_by_label)
        if system != last_system:
            last_hash = "sha256:" + sha256_hex(system)
            last_system = system
        data: dict[str, Any] = {
            "judge": {
                **settings,
                "model": options.model.id,
                "replyModel": reply.model,
                "template": version,
                "promptHash": last_hash,
                "settingsHash": settings_hash,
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
    input: Callable[[Any], str | None] | None = None,
    output: Callable[[Any], str | None] | None = None,
    context: Callable[[EvalCase[Any, Any], Any], str | None] | None = None,
    expected: str | Callable[[Any], str | None] | None = None,
    temperature: float | None = None,
) -> Scorer[Any, Any, Any]:
    selected = (rubric_v2 if context is not None else rubric_v1) if template is None else template
    return _make(
        Options(
            judge="rubric_judge",
            name=name,
            model=model,
            rubric=rubric,
            template=selected,
            input=input,
            output=output,
            context=context,
            expected=expected,
            temperature=temperature,
        )
    )


def trajectory_judge(  # noqa: PLR0913 - documented options
    *,
    model: ModelClient,
    rubric: str,
    name: str = "trajectory",
    template: JudgeTemplate | None = None,
    input: Callable[[Any], str | None] | None = None,
    expected: str | Callable[[Any], str | None] | None = None,
    temperature: float | None = None,
) -> Scorer[Any, Any, Any]:
    """Grade the ordered recorded trajectory through the strict rubric verdict pipeline."""
    judge = _make(
        Options(
            judge="trajectory_judge",
            name=name,
            model=model,
            rubric=rubric,
            template=trajectory_v1 if template is None else template,
            input=input,
            expected=expected,
            temperature=temperature,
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
    input: Callable[[Any], str | None] | None = None,
    output: Callable[[Any], str | None] | None = None,
    context: Callable[[EvalCase[Any, Any], Any], str | None] | None = None,
    expected: str | Callable[[Any], str | None] | None = None,
    temperature: float | None = None,
    pass_label: Callable[[str], bool] | None = None,
) -> Scorer[Any, Any, Any]:
    selected = (
        (classifier_v2 if context is not None else classifier_v1) if template is None else template
    )
    return _make(
        Options(
            judge="classifier_judge",
            name=name,
            model=model,
            rubric=rubric,
            template=selected,
            input=input,
            output=output,
            context=context,
            expected=expected,
            temperature=temperature,
            choices=read_choices(choices),
            pass_label=pass_label,
        )
    )
