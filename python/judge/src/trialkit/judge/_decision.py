"""A scorer for provider-neutral bounded decision questions."""

from __future__ import annotations

import asyncio
import json
import math
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Literal, NotRequired, TypedDict, TypeGuard, cast

from trialkit.core import (
    DecisionClient,
    DecisionQuestion,
    DecisionReply,
    DecisionRequest,
    EvalCase,
    InfrastructureError,
    Scorer,
    ScoreValue,
    Span,
    TokenUsage,
    TrialContext,
    scorer,
)
from trialkit.core.adapter import misuse
from trialkit.core.internal import utf16_order
from trialkit.core.util import canonical_json, describe_value, error_message, sha256_hex, trim_text

from ._decision_error import DecisionResponseError


class YesNoDecision(TypedDict):
    kind: Literal["yesNo"]
    text: str
    weight: NotRequired[float]


class ScoreDecision(TypedDict):
    kind: Literal["score"]
    text: str
    levels: Sequence[str]
    weight: NotRequired[float]


class ChoiceDecision(TypedDict):
    kind: Literal["choice"]
    text: str
    options: Mapping[str, float | None]
    weight: NotRequired[float]


DecisionJudgeQuestion = YesNoDecision | ScoreDecision | ChoiceDecision


def _finite(value: object) -> TypeGuard[int | float]:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _probability(value: object) -> bool:
    return _finite(value) and 0 <= cast(float, value) <= 1


def _nonblank(value: object, option: str) -> None:
    if not isinstance(value, str) or not trim_text(value):
        raise TypeError(
            f"decision_judge: {option} must be a nonblank string, got {describe_value(value)}"
        )


def _questions(raw: Sequence[DecisionJudgeQuestion]) -> list[dict[str, Any]]:
    if not isinstance(raw, list | tuple) or not raw:
        raise TypeError(
            f"decision_judge: questions must be a nonempty array, got {describe_value(raw)}"
        )
    result: list[dict[str, Any]] = []
    for index, question in enumerate(raw):
        where = f"questions[{index}]"
        if not isinstance(question, dict):
            raise TypeError(
                f"decision_judge: {where} must be an object, got {describe_value(question)}"
            )
        kind = question.get("kind")
        allowed = {
            "yesNo": {"kind", "text", "weight"},
            "score": {"kind", "text", "weight", "levels"},
            "choice": {"kind", "text", "weight", "options"},
        }
        if not isinstance(kind, str) or kind not in allowed:
            raise TypeError(
                f"decision_judge: {where}.kind must be yesNo, score or choice, got "
                f"{describe_value(kind)}"
            )
        unknown = next((key for key in question if key not in allowed[kind]), None)
        if unknown is not None:
            raise TypeError(f"decision_judge: {where}: {describe_value(unknown)} is not an option")
        text = question.get("text")
        _nonblank(text, f"{where}.text")
        weight = question.get("weight", 1)
        if not _finite(weight) or weight <= 0:
            raise TypeError(
                f"decision_judge: {where}.weight must be positive and finite, got "
                f"{describe_value(weight)}"
            )
        item: dict[str, Any] = {
            "kind": kind,
            "text": text,
            "name": f"q{index + 1}",
            "weight": weight,
        }
        if kind == "score":
            levels = question.get("levels")
            if (
                not isinstance(levels, list | tuple)
                or not 2 <= len(levels) <= 10
                or any(not isinstance(x, str) or not trim_text(x) for x in levels)
                or len(set(levels)) != len(levels)
            ):
                raise TypeError(
                    f"decision_judge: {where}.levels must have 2 to 10 distinct nonblank "
                    f"strings, got {describe_value(levels)}"
                )
            item["levels"] = list(levels)
        if kind == "choice":
            options = question.get("options")
            if (
                not isinstance(options, Mapping)
                or len(options) < 2
                or any(
                    not isinstance(label, str)
                    or not trim_text(label)
                    or (credit is not None and not _probability(credit))
                    for label, credit in options.items()
                )
            ):
                raise TypeError(
                    f"decision_judge: {where}.options must map at least 2 nonblank labels "
                    f"to credits in [0, 1] or null, got {describe_value(options)}"
                )
            item["options"] = {label: options[label] for label in sorted(options, key=utf16_order)}
        result.append(item)
    return result


def _request_questions(questions: list[dict[str, Any]]) -> list[DecisionQuestion]:
    result: list[DecisionQuestion] = []
    for q in questions:
        item = {"kind": q["kind"], "name": q["name"], "text": q["text"]}
        if q["kind"] == "score":
            item["levels"] = list(q["levels"])
        if q["kind"] == "choice":
            item["options"] = list(q["options"])
        result.append(cast(DecisionQuestion, item))
    return result


def _unreadable(message: str) -> InfrastructureError:
    return InfrastructureError(f"decision judge reply unreadable: {message}")


def _record_usage(ctx: TrialContext, usage: object) -> None:
    if usage is None:
        return
    if not isinstance(usage, TokenUsage):
        raise _unreadable("invalid usage")
    values = (
        usage.input_tokens,
        usage.output_tokens,
        usage.cached_input_tokens,
        usage.reasoning_tokens,
        usage.cost,
    )
    if any(value is not None and (not _finite(value) or value < 0) for value in values):
        raise _unreadable("invalid usage")
    if not _finite((usage.input_tokens or 0) + (usage.output_tokens or 0)):
        raise _unreadable("invalid usage token counts")
    ctx.add_usage(
        usage.input_tokens,
        usage.output_tokens,
        cached_input_tokens=usage.cached_input_tokens,
        reasoning_tokens=usage.reasoning_tokens,
        cost=usage.cost,
    )


def _validate_answer(q: dict[str, Any], answer: dict[str, Any] | None) -> None:
    name = q["name"]
    if answer is None or answer.get("kind") != q["kind"]:
        raise _unreadable(f"answer {name} has a missing or wrong kind")
    if "confidence" in answer and not _probability(answer["confidence"]):
        raise _unreadable(f"answer {name} has an invalid confidence")
    if q["kind"] == "yesNo":
        if not _probability(answer.get("probability")):
            raise _unreadable(f"answer {name} has an invalid probability")
        return
    ps = answer.get("probabilities")
    if q["kind"] == "score":
        if not isinstance(ps, list | tuple) or len(ps) != len(q["levels"]):
            raise _unreadable(f"answer {name} has wrong levels")
        values = list(ps)
    else:
        if not isinstance(ps, dict) or set(ps) != set(q["options"]):
            raise _unreadable(f"answer {name} has wrong options")
        values = [ps[label] for label in q["options"]]
    if not all(_probability(p) for p in values):
        raise _unreadable(f"answer {name} has an invalid distribution")
    total = 0.0
    for p in values:
        total += p
    if abs(total - 1) > 0.000001:
        raise _unreadable(f"answer {name} has an invalid distribution")


def _validate(reply: DecisionReply, questions: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    if (
        not isinstance(reply, DecisionReply)
        or not isinstance(reply.model, str)
        or not reply.model
        or not isinstance(reply.answers, list | tuple)
    ):
        raise _unreadable("model and answers are required")
    answers: dict[str, dict[str, Any]] = {}
    for raw in reply.answers:
        if (
            not isinstance(raw, dict)
            or not isinstance(raw.get("name"), str)
            or raw["name"] in answers
        ):
            raise _unreadable("answers must have distinct question names")
        answers[raw["name"]] = raw
    if len(answers) != len(questions):
        raise _unreadable("every question must be answered exactly once")
    for q in questions:
        _validate_answer(q, answers.get(q["name"]))
    return answers


def _breakdown(q: dict[str, Any], answer: dict[str, Any], *, strict: bool) -> dict[str, Any]:
    kind = q["kind"]
    if kind == "yesNo":
        p = answer["probability"]
        value: float | None = p
        probabilities: Any = {"yes": p, "no": 1 - p}
        confidence = abs(2 * p - 1)
        passed: bool | None = p >= 0.5
    elif kind == "score":
        ps = list(answer["probabilities"])
        probabilities = ps
        total = 0.0
        for index, p in enumerate(ps):
            total += index * p
        value = min(1.0, total / (len(ps) - 1))
        top = max(ps)
        confidence = answer.get("confidence", abs(2 * top - 1))
        passed = ps.index(top) == len(ps) - 1
    else:
        ps = answer["probabilities"]
        probabilities = {label: ps[label] for label in q["options"]}
        excluded = mass = credited = 0.0
        best = -1.0
        best_credit = 0.0
        for label, credit in q["options"].items():
            p = ps[label]
            if credit is None:
                excluded += p
            else:
                mass += p
                credited += p * credit
                if p > best:
                    best, best_credit = p, credit
        value = None if excluded >= 0.5 else credited / mass
        confidence = answer.get("confidence", abs(2 * max(ps.values()) - 1))
        passed = None if value is None else best_credit == 1
    result = {
        "name": q["name"],
        "text": q["text"],
        "kind": kind,
        "weight": q["weight"],
        "value": value,
        "applicable": value is not None,
        "probabilities": probabilities,
        "confidence": confidence,
    }
    if strict:
        result["passed"] = passed
    return result


def decision_judge(  # noqa: PLR0913 - public keyword options
    *,
    client: DecisionClient,
    questions: Sequence[DecisionJudgeQuestion],
    name: str = "decision",
    version: str = "1",
    state: Callable[[EvalCase[Any, Any], Any, Sequence[Span]], Any] | None = None,
    threshold: float = 0.5,
    strict: bool = False,
) -> Scorer[Any, Any, Any]:
    """Score one decision request per trial."""
    if (
        not isinstance(getattr(client, "id", None), str)
        or not client.id
        or not callable(getattr(client, "decide", None))
    ):
        raise TypeError(
            f"decision_judge: client must be a DecisionClient, got {describe_value(client)}"
        )
    _nonblank(name, "name")
    _nonblank(version, "version")
    if state is not None and not callable(state):
        raise TypeError(f"decision_judge: state must be a function, got {describe_value(state)}")
    if not _probability(threshold):
        raise TypeError(
            f"decision_judge: threshold must be in [0, 1], got {describe_value(threshold)}"
        )
    if not isinstance(strict, bool):
        raise TypeError(f"decision_judge: strict must be a boolean, got {describe_value(strict)}")
    normalized = _questions(questions)
    questions_hash = "sha256:" + sha256_hex(canonical_json(normalized))
    settings_hash = "sha256:" + sha256_hex(
        canonical_json({"threshold": threshold, "strict": strict})
    )

    @scorer(name=name, version=version)
    async def score(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        selected = (
            state(case, output, ctx.spans)
            if state is not None
            else {"input": case.input, "output": output}
        )
        try:
            selected = json.loads(canonical_json(selected))
        except (TypeError, ValueError, RecursionError) as error:
            raise misuse(
                TypeError(f"decision_judge: state must be JSON for case {case.id}")
            ) from error
        try:
            reply = await client.decide(DecisionRequest(selected, _request_questions(normalized)))
        except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
            raise
        except BaseException as error:
            if isinstance(error, DecisionResponseError):
                _record_usage(ctx, error.usage)
            raise InfrastructureError(f"judge model call failed: {error_message(error)}") from error
        if isinstance(reply, DecisionReply):
            _record_usage(ctx, reply.usage)
        answers = _validate(reply, normalized)
        rows = [_breakdown(q, answers[q["name"]], strict=strict) for q in normalized]
        applicable = [row for row in rows if row["applicable"]]
        total = weights = 0.0
        scale = max((row["weight"] for row in applicable), default=1.0)
        for row in applicable:
            weight = row["weight"] / scale
            total += row["value"] * weight
            weights += weight
        value = (
            (1.0 if all(row["passed"] for row in applicable) else 0.0)
            if strict
            else (min(1.0, total / weights) if weights else 1.0)
        )
        passed = value == 1 if strict else value >= threshold
        reason = (
            " ".join(
                f"{row['name']}: {'applicable' if row['applicable'] else 'not applicable'}."
                for row in rows
            )
            + f" Decision score: {'pass' if passed else 'fail'}."
        )
        judge = {
            "template": f"decision@{version}",
            "model": client.id,
            "replyModel": reply.model,
            "promptHash": questions_hash,
            "questionsHash": questions_hash,
            "settingsHash": settings_hash,
            "promptSource": "built-in",
        }
        return ScoreValue(
            value,
            passed,
            reason,
            {
                "questions": rows,
                "confidence": min(row["confidence"] for row in rows),
                "judge": judge,
            },
        )

    return score
