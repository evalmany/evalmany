"""Reviewed evaluation steps, one-call drafting, and strict integer-grade judges."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, TypedDict

from trialkit.core import EvalCase, InfrastructureError, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.adapter import misuse
from trialkit.core.util import canonical_json, describe_value, error_message, sha256_hex, trim_text

from ._conversation import Conversation, ConversationProblem, read_conversation
from ._judge import Setup, _fields, _prompt, ask_judge, recorder
from ._judge_options import Options, check_function, check_model, check_name, check_options
from ._model import ModelClient, ModelMessage, ModelReply, ModelRequest
from ._reply import check_temperature, fields_problem, read_object, reply_unreadable
from ._templates import (
    JudgeTemplate,
    conversation_steps_v1,
    evaluation_steps_v1,
    render,
    steps_v1,
)
from ._text import check_well_formed


class ScoreBand(TypedDict):
    """An inclusive integer grade range and the evidence that belongs in it."""

    min: int
    max: int
    description: str


def _text(who: str, option: str, value: object) -> str:
    if not isinstance(value, str) or not trim_text(value):
        raise TypeError(f"{who}: {option} must be a nonblank string, got {describe_value(value)}")
    check_well_formed(f"{who}: {option}", value)
    return value


def _steps(who: str, value: object) -> tuple[str, ...]:
    if not isinstance(value, list | tuple) or not value:
        raise TypeError(f"{who}: steps must be a nonempty array, got {describe_value(value)}")
    return tuple(_text(who, f"steps[{index}]", item) for index, item in enumerate(value))


def _bound(who: str, key: str, value: object) -> int:
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not 1 <= value <= 10
        or int(value) != value
    ):
        raise ValueError(
            f"{who}: {key} must be an integer from 1 to 10, got {describe_value(value)}"
        )
    return int(value)


def _bands(who: str, value: object) -> tuple[ScoreBand, ...]:
    if value is None:
        return ()
    if not isinstance(value, list | tuple) or not value:
        raise TypeError(f"{who}: scoreBands must be a nonempty array, got {describe_value(value)}")
    result: list[ScoreBand] = []
    occupied: set[int] = set()
    for index, item in enumerate(value):
        where = f"{who}: scoreBands[{index}]"
        if not isinstance(item, Mapping):
            raise TypeError(f"{where} must be an object, got {describe_value(item)}")
        unknown = set(item) - {"min", "max", "description"}
        if unknown:
            raise TypeError(f"{where}: unknown scoreBands key {describe_value(sorted(unknown)[0])}")
        low = _bound(where, "min", item.get("min"))
        high = _bound(where, "max", item.get("max"))
        description = _text(where, "description", item.get("description"))
        if low > high:
            raise ValueError(f"{where}: min must be <= max, got {low} > {high}")
        for grade in range(low, high + 1):
            if grade in occupied:
                raise ValueError(f"{where}: scoreBands overlap at grade {grade}")
            occupied.add(grade)
        result.append({"min": low, "max": high, "description": description})
    return tuple(result)


def _in_bands(grade: int, bands: Sequence[ScoreBand]) -> bool:
    return not bands or any(band["min"] <= grade <= band["max"] for band in bands)


@dataclass(frozen=True, slots=True)
class _Policy:
    rubric: str
    steps_hash: str
    bands: tuple[ScoreBand, ...]
    threshold: float
    strict: bool


def _policy(  # noqa: PLR0913 - shared public score controls
    who: str,
    model: ModelClient,
    steps: Sequence[str],
    bands: Sequence[ScoreBand] | None,
    *,
    threshold: float,
    strict: bool,
    name: str,
    temperature: float | None,
) -> _Policy:
    check_name(who, name)
    _text(who, "name", name)
    check_model(who, model)
    check_temperature(who, temperature)
    frozen = _steps(who, steps)
    selected = _bands(who, bands)
    if (
        isinstance(threshold, bool)
        or not isinstance(threshold, int | float)
        or not 0 <= threshold <= 1
    ):
        raise ValueError(
            f"{who}: threshold must be a number from 0 to 1, got {describe_value(threshold)}"
        )
    if not isinstance(strict, bool):
        raise TypeError(f"{who}: strict must be a boolean, got {describe_value(strict)}")
    if strict and not _in_bands(10, selected):
        raise ValueError(f"{who}: strict requires scoreBands to include grade 10")
    return _Policy(
        canonical_json({"steps": frozen, "scoreBands": selected}),
        "sha256:" + sha256_hex(canonical_json(frozen)),
        selected,
        1 if strict else threshold,
        strict,
    )


async def generate_steps(
    *,
    criteria: str | None = None,
    steps: Sequence[str] | None = None,
    model: ModelClient | None = None,
    temperature: float | None = None,
) -> tuple[str, ...]:
    """Draft steps in one call, or validate supplied steps without a call. Review before use."""
    who = "generate_steps"
    if (criteria is None) == (steps is None):
        raise TypeError(f"{who}: supply exactly one of criteria or steps")
    if steps is not None:
        if model is not None or temperature is not None:
            raise TypeError(f"{who}: model and temperature are only valid with criteria")
        return _steps(who, steps)
    selected = _text(who, "criteria", criteria)
    check_model(who, model)
    assert model is not None  # checked above
    check_temperature(who, temperature)
    template = evaluation_steps_v1
    system, user = render(template, {"criteria": selected})
    try:
        reply = await model.generate(
            ModelRequest(
                messages=(ModelMessage("system", system), ModelMessage("user", user)),
                json_schema={"name": template.id, "schema": template.schema},
                temperature=temperature,
            )
        )
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        raise InfrastructureError(
            f"step generation model call failed: {error_message(error)}"
        ) from error
    data = read_object(reply, "step generation")
    problem = fields_problem(data, ("steps",))
    if problem is not None:
        raise reply_unreadable("step generation", problem)
    try:
        return _steps(who, data["steps"])
    except (TypeError, ValueError) as error:
        raise reply_unreadable("step generation", error_message(error)) from error


def _read_grade(reply: ModelReply, bands: Sequence[ScoreBand]) -> tuple[int, str]:
    data = _fields(reply, ("reason", "grade"))
    try:
        grade = _bound("judge reply unreadable", '"grade"', data["grade"])
    except ValueError as error:
        raise InfrastructureError(str(error)) from error
    if not _in_bands(grade, bands):
        raise reply_unreadable("judge", f"grade {grade} is outside scoreBands")
    return grade, data["reason"]


def _judge(
    options: Options,
    template: JudgeTemplate,
    policy: _Policy,
    prompt: Callable[[EvalCase[Any, Any], Any], tuple[str, str]],
) -> Scorer[Any, Any, Any]:
    setup = Setup(
        name=options.name,
        model=options.model,
        template=template,
        prompt_source="built-in",
        temperature=options.temperature,
        evidence_rule="canonical-json" if template.id == "steps" else "conversation@1",
        choices=None,
        pass_by_label=None,
    )
    record = recorder(
        setup,
        {
            "stepsHash": policy.steps_hash,
            "scoreBands": list(policy.bands),
            "threshold": policy.threshold,
            "strict": policy.strict,
        },
    )

    @scorer(name=options.name, version=f"{template.id}@{template.version}")
    async def evaluate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        system, user = prompt(case, output)
        reply = await ask_judge(setup, system, user, ctx)
        grade, reason = _read_grade(reply, policy.bands)
        value = int(grade == 10) if policy.strict else (grade - 1) / 9
        return ScoreValue(
            value,
            value >= policy.threshold,
            reason,
            {"grade": grade, "judge": record(reply.model, system)},
        )

    return evaluate


def steps_judge(  # noqa: PLR0913 - documented judge options
    *,
    model: ModelClient,
    steps: Sequence[str],
    score_bands: Sequence[ScoreBand] | None = None,
    threshold: float = 0.5,
    strict: bool = False,
    name: str = "steps",
    temperature: float | None = None,
    input: Callable[[Any], str | None] | None = None,
    output: Callable[[Any], str | None] | None = None,
    expected: str | Callable[[Any], str | None] | None = None,
    context: Callable[[EvalCase[Any, Any], Any], str | None] | None = None,
) -> Scorer[Any, Any, Any]:
    """Grade output with frozen steps; only grade 10 is best, including with score bands."""
    fixed = _policy(
        "steps_judge",
        model,
        steps,
        score_bands,
        threshold=threshold,
        strict=strict,
        name=name,
        temperature=temperature,
    )
    options = Options(
        judge="steps_judge",
        name=name,
        model=model,
        rubric=fixed.rubric,
        template=steps_v1,
        input=input,
        output=output,
        expected=expected,
        context=context if context is not None else lambda _case, _output: "(none)",
        temperature=temperature,
    )
    check_options(options)

    def prompt(case: EvalCase[Any, Any], result: Any) -> tuple[str, str]:
        return _prompt(options, steps_v1, case, result)

    return _judge(options, steps_v1, fixed, prompt)


def conversation_steps_judge(  # noqa: PLR0913 - documented judge options
    *,
    model: ModelClient,
    steps: Sequence[str],
    score_bands: Sequence[ScoreBand] | None = None,
    threshold: float = 0.5,
    strict: bool = False,
    name: str = "conversation-steps",
    temperature: float | None = None,
    output: Callable[[Any], Conversation | None] | None = None,
) -> Scorer[Any, Any, Any]:
    """Grade a complete, validated conversation with frozen evaluation steps."""
    fixed = _policy(
        "conversation_steps_judge",
        model,
        steps,
        score_bands,
        threshold=threshold,
        strict=strict,
        name=name,
        temperature=temperature,
    )
    check_function("conversation_steps_judge", "output", output)
    options = Options(
        judge="conversation_steps_judge",
        name=name,
        model=model,
        rubric=fixed.rubric,
        template=conversation_steps_v1,
        temperature=temperature,
    )

    def prompt(case: EvalCase[Any, Any], result: Any) -> tuple[str, str]:
        selected = result if output is None else output(result)
        try:
            text = read_conversation(selected).text
        except ConversationProblem as error:
            raise misuse(
                TypeError(
                    f"conversation_steps_judge: invalid conversation for case {case.id}: {error}"
                )
            ) from error
        return render(conversation_steps_v1, {"rubric": fixed.rubric, "output": text})

    return _judge(options, conversation_steps_v1, fixed, prompt)
