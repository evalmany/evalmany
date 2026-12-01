"""Strict reading of a model reply, shared by the judges and the case generator."""

from __future__ import annotations

import asyncio
import json
import math
import re
from collections.abc import Mapping, Sequence
from typing import Any, TypeGuard

from trialkit.core import InfrastructureError, ModelReply, TokenUsage, TrialContext
from trialkit.core.util import describe_value, error_message, trim_text

# One surrounding fence, as models often write it. Nothing else around the JSON is accepted.
_FENCE = re.compile(r"^```json[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*```$")


def _bad_constant(value: str) -> Any:
    raise ValueError(f"invalid JSON constant {value}")


def loads_strict(text: str | bytes) -> Any:
    """Parses JSON text as `JSON.parse` does in TypeScript: `NaN` and `Infinity` are no JSON."""
    return json.loads(text, parse_constant=_bad_constant)


def is_model_client(model: object) -> bool:
    """True for an object with a string `id` and a callable `generate`: what a caller needs."""
    return isinstance(getattr(model, "id", None), str) and callable(
        getattr(model, "generate", None)
    )


def reply_unreadable(subject: str, detail: str) -> InfrastructureError:
    """The error of a reply that cannot be read. It is about infrastructure, never a verdict.

    Raise it with `from` to keep the cause. `subject` names the caller in the message: `judge`.
    """
    return InfrastructureError(f"{subject} reply unreadable: {detail}")


def finite_number(value: object) -> TypeGuard[int | float]:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def record_reply_usage(ctx: TrialContext, usage: object, subject: str) -> None:
    """Validate port data before recording it; core still owns cumulative usage errors."""
    if usage is None:
        return
    try:
        if not isinstance(usage, TokenUsage):
            raise TypeError(f"expected TokenUsage or None, got {describe_value(usage)}")
        input_tokens = usage.input_tokens
        output_tokens = usage.output_tokens
        cached_input_tokens = usage.cached_input_tokens
        reasoning_tokens = usage.reasoning_tokens
        cost = usage.cost
        has_usage = False
        for field, value in (
            ("input_tokens", input_tokens),
            ("output_tokens", output_tokens),
            ("cached_input_tokens", cached_input_tokens),
            ("reasoning_tokens", reasoning_tokens),
            ("cost", cost),
        ):
            if value is None:
                continue
            has_usage = True
            if not finite_number(value) or value < 0:
                raise ValueError(
                    f"{field} must be a finite, non-negative number, got {describe_value(value)}"
                )
        if not has_usage:
            raise ValueError("report at least one token count or cost, or omit usage")
        if not finite_number((input_tokens or 0) + (output_tokens or 0)):
            raise ValueError(
                "input_tokens plus output_tokens must be finite, got "
                f"{describe_value(input_tokens)} and {describe_value(output_tokens)}"
            )
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        raise reply_unreadable(subject, f"invalid usage: {error_message(error)}") from error
    ctx.add_usage(
        input_tokens,
        output_tokens,
        cached_input_tokens=cached_input_tokens,
        reasoning_tokens=reasoning_tokens,
        cost=cost,
    )


def read_object(reply: ModelReply, subject: str) -> dict[str, Any]:
    """The structured output when it is a dict, else the reply text as a JSON object.

    One surrounding `json` fence is removed from the text first. Anything else raises the error of
    `reply_unreadable`, with the parse error as its cause.
    """
    if isinstance(reply.json, dict):
        return reply.json
    text = trim_text(reply.text) if isinstance(reply.text, str) else ""
    match = _FENCE.fullmatch(text)
    try:
        data = loads_strict(match.group(1) if match else text)
    except (ValueError, TypeError, RecursionError) as error:
        raise reply_unreadable(
            subject, f"the reply is not valid JSON: {describe_value(text)}"
        ) from error
    if not isinstance(data, dict):
        raise reply_unreadable(subject, f"the reply is not a JSON object: {describe_value(text)}")
    return data


def fields_problem(data: Mapping[str, Any], names: Sequence[str]) -> str | None:
    """What is wrong when the mapping has other keys than `names`: the missing ones first, then
    the unexpected ones. Nothing when it has exactly these keys.
    """
    missing = [name for name in names if name not in data]
    if missing:
        return f"missing {_fields(missing)}"
    extra = [key for key in data if key not in names]
    if extra:
        return f"unexpected {_fields(extra)}"
    return None


def _fields(names: Sequence[str]) -> str:
    noun = "field" if len(names) == 1 else "fields"
    return f"{noun} {', '.join(describe_value(name) for name in names)}"


def check_temperature(subject: str, value: float | None) -> float | None:
    """Shared judge/generation rule; None means no temperature request field."""
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int | float) or not 0 <= value <= 2:
        raise ValueError(
            f"{subject}: temperature must be a number from 0 to 2, got {describe_value(value)}"
        )
    return value
