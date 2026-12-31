"""Shared decision calls, reply validation, usage and confidence."""

from __future__ import annotations

import asyncio
from collections.abc import Iterable, Sequence
from copy import deepcopy
from typing import Any, cast

from evalmany.core import (
    DecisionAnswer,
    DecisionClient,
    DecisionQuestion,
    DecisionReply,
    DecisionRequest,
    InfrastructureError,
    TrialContext,
)
from evalmany.core.adapter import misuse
from evalmany.core.internal import (
    MeteredResponseError,
    check_trial_dispatch,
    finite_number,
    record_reply_usage,
)
from evalmany.core.util import describe_value, error_message

from ._reply import cancellation_baseline, check_cancelled, reply_unreadable

_DISTRIBUTION_SUM_TOLERANCE = 1e-6


def decision_client_of(value: object, option: str) -> DecisionClient:
    client = cast("DecisionClient", value)
    if (
        not isinstance(getattr(client, "id", None), str)
        or not client.id
        or not callable(getattr(client, "decide", None))
    ):
        raise misuse(TypeError(f"{option} must be a DecisionClient, got {describe_value(value)}"))
    return client


def _probability(value: object) -> bool:
    return finite_number(value) and 0 <= cast(float, value) <= 1


class _ReplyProblem(Exception):
    """A validation refusal, not an exception raised while reading the reply."""


def _unreadable(message: str) -> _ReplyProblem:
    return _ReplyProblem(f"decision judge reply unreadable: {message}")


def _check_distribution(name: str, values: Iterable[float]) -> None:
    total = 0.0
    for p in values:
        if not _probability(p):
            raise _unreadable(f"answer {name} has an invalid distribution")
        total += p
    if not 1 - _DISTRIBUTION_SUM_TOLERANCE <= total <= 1 + _DISTRIBUTION_SUM_TOLERANCE:
        raise _unreadable(f"answer {name} has an invalid distribution")


def _checked_answer(q: DecisionQuestion, answer: dict[str, Any] | None) -> DecisionAnswer:
    name = q["name"]
    if answer is None or answer.get("kind") != q["kind"]:
        raise _unreadable(f"answer {name} has a missing or wrong kind")
    confidence = None
    if "confidence" in answer:
        confidence = answer["confidence"]
        if not _probability(confidence):
            raise _unreadable(f"answer {name} has an invalid confidence")
    if q["kind"] == "yesNo":
        yes = answer.get("probability")
        if not _probability(yes):
            raise _unreadable(f"answer {name} has an invalid probability")
        return {"kind": "yesNo", "name": name, "probability": cast(float, yes)}
    ps = answer.get("probabilities")
    checked: DecisionAnswer
    if q["kind"] == "score":
        if not isinstance(ps, list | tuple) or len(ps) != len(q["levels"]):
            raise _unreadable(f"answer {name} has wrong levels")
        levels = list(ps)
        if len(levels) != len(q["levels"]):
            raise _unreadable(f"answer {name} has wrong levels")
        checked = {"kind": "score", "name": name, "probabilities": levels}
        values: Iterable[float] = levels
    else:
        if not isinstance(ps, dict) or set(ps) != set(q["options"]):
            raise _unreadable(f"answer {name} has wrong options")
        options = {label: ps[label] for label in q["options"]}
        checked = {"kind": "choice", "name": name, "probabilities": options}
        values = options.values()
    _check_distribution(name, values)
    if confidence is not None:
        checked["confidence"] = confidence
    return checked


def _validate(
    reply: DecisionReply, questions: Sequence[DecisionQuestion]
) -> tuple[dict[str, DecisionAnswer], str]:
    if not isinstance(reply, DecisionReply):
        raise _unreadable("model and answers are required")
    model = reply.model
    if not isinstance(model, str) or not model:
        raise _unreadable("model and answers are required")
    raw_answers = reply.answers
    if not isinstance(raw_answers, list | tuple):
        raise _unreadable("model and answers are required")
    answers: dict[str, dict[str, Any]] = {}
    for raw in raw_answers:
        if not isinstance(raw, dict):
            raise _unreadable("answers must have distinct question names")
        name = raw.get("name")
        if not isinstance(name, str) or name in answers:
            raise _unreadable("answers must have distinct question names")
        answers[name] = raw
    if len(answers) != len(questions):
        raise _unreadable("every question must be answered exactly once")
    for q in questions:
        name = q["name"]
        answers[name] = cast("dict[str, Any]", _checked_answer(q, answers.get(name)))
    return cast("dict[str, DecisionAnswer]", answers), model


def confidence_of(answer: DecisionAnswer) -> float:
    if answer["kind"] == "yesNo":
        return abs(2 * answer["probability"] - 1)
    confidence = answer.get("confidence")
    if confidence is not None:
        return confidence
    values = (
        answer["probabilities"] if answer["kind"] == "score" else answer["probabilities"].values()
    )
    return abs(2 * max(values) - 1)


async def ask_decisions(
    *, client: DecisionClient, state: Any, questions: Sequence[DecisionQuestion], ctx: TrialContext
) -> tuple[dict[str, DecisionAnswer], str]:
    """Send one bounded request, account its usage and validate every answer."""
    request = DecisionRequest(state, deepcopy(questions))
    before = await cancellation_baseline()
    if before:
        check_trial_dispatch(ctx)
    try:
        reply = await client.decide(request)
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        if isinstance(error, MeteredResponseError):
            record_reply_usage(ctx, error.usage, "decision judge")
        check_cancelled(before)
        raise InfrastructureError(f"judge model call failed: {error_message(error)}") from error
    try:
        usage = reply.usage if isinstance(reply, DecisionReply) else None
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        raise reply_unreadable("decision judge", "invalid usage") from error
    record_reply_usage(ctx, usage, "decision judge")
    check_cancelled(before)
    try:
        validated = _validate(reply, questions)
    except _ReplyProblem as problem:
        raise InfrastructureError(str(problem)) from None
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        raise InfrastructureError(
            "decision judge reply unreadable: cannot read model or answers"
        ) from error
    check_cancelled(before)
    return validated
