"""Shared decision calls, reply validation, usage and confidence."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from copy import deepcopy
from typing import Any, cast

from trialkit.core import (
    DecisionAnswer,
    DecisionClient,
    DecisionQuestion,
    DecisionReply,
    DecisionRequest,
    InfrastructureError,
    TrialContext,
)
from trialkit.core.util import describe_value, error_message

from ._decision_error import DecisionResponseError
from ._reply import finite_number, record_reply_usage


def decision_client_of(value: object, option: str) -> DecisionClient:
    client = cast("DecisionClient", value)
    if (
        not isinstance(getattr(client, "id", None), str)
        or not client.id
        or not callable(getattr(client, "decide", None))
    ):
        raise TypeError(f"{option} must be a DecisionClient, got {describe_value(value)}")
    return client


def _probability(value: object) -> bool:
    return finite_number(value) and 0 <= cast(float, value) <= 1


def _unreadable(message: str) -> InfrastructureError:
    return InfrastructureError(f"decision judge reply unreadable: {message}")


def _validate_answer(q: DecisionQuestion, answer: dict[str, Any] | None) -> None:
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
    if not 1 - 0.000001 <= total <= 1 + 0.000001:
        raise _unreadable(f"answer {name} has an invalid distribution")


def _validate(
    reply: DecisionReply, questions: Sequence[DecisionQuestion]
) -> dict[str, DecisionAnswer]:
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
    return cast("dict[str, DecisionAnswer]", answers)


def confidence_of(answer: DecisionAnswer) -> float:
    if answer["kind"] == "yesNo":
        return abs(2 * answer["probability"] - 1)
    values = (
        answer["probabilities"] if answer["kind"] == "score" else answer["probabilities"].values()
    )
    return answer.get("confidence", abs(2 * max(values) - 1))


async def ask_decisions(
    *, client: DecisionClient, state: Any, questions: Sequence[DecisionQuestion], ctx: TrialContext
) -> tuple[dict[str, DecisionAnswer], str]:
    """Send one bounded request, account its usage and validate every answer."""
    try:
        reply = await client.decide(DecisionRequest(state, deepcopy(questions)))
        usage = reply.usage if isinstance(reply, DecisionReply) else None
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        if isinstance(error, DecisionResponseError):
            record_reply_usage(ctx, error.usage, "decision judge")
        raise InfrastructureError(f"judge model call failed: {error_message(error)}") from error
    record_reply_usage(ctx, usage, "decision judge")
    return _validate(reply, questions), reply.model
