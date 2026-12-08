"""Strict reading of a model reply, shared by the judges and the case generator."""

from __future__ import annotations

import asyncio
import json
import math
import re
from collections.abc import Callable, Iterator, Mapping, Sequence
from typing import Any, TypeGuard, cast

from trialkit.core import InfrastructureError, ModelReply, TokenUsage, TrialContext
from trialkit.core.util import describe_value, error_message, trim_text

# One surrounding fence, as models often write it. Nothing else around the JSON is accepted.
_FENCE = re.compile(r"^```(?:json)?[ \t]*\r?\n([\s\S]*)\r?\n[ \t]*```$")


class MeteredResponseError(InfrastructureError):
    """A rejected provider response can still report the usage it consumed."""

    def __init__(self, message: str, usage: TokenUsage | None) -> None:
        super().__init__(message)
        self.usage = usage


def _bad_constant(value: str) -> Any:
    raise ValueError(f"invalid JSON constant {value}")


def loads_strict(text: str | bytes, *, parse_int: Callable[[str], int | float] = int) -> Any:
    """Parses JSON text as `JSON.parse` does in TypeScript: `NaN` and `Infinity` are no JSON."""
    return json.loads(text, parse_constant=_bad_constant, parse_int=parse_int)


def wire_int(text: str) -> int | float:
    """An integer of an HTTP reply as ECMAScript reads it: exact within ±2^53, else a double."""
    # 2^53 has 16 digits: a longer text is out of range and is never parsed as an integer.
    if len(text) <= 17 and abs(int(text)) <= 2**53:
        return int(text)
    return float(text)


def is_model_client(model: object) -> bool:
    """True for an object with a string `id` and a callable `generate`: what a caller needs."""
    return isinstance(getattr(model, "id", None), str) and callable(
        getattr(model, "generate", None)
    )


def reply_unreadable(
    subject: str, detail: str, error_class: type[InfrastructureError] = InfrastructureError
) -> InfrastructureError:
    """The error of a reply that cannot be read. It is about infrastructure, never a verdict.

    Raise it with `from` to keep the cause. `subject` names the caller in the message: `judge`.
    `error_class` is a subclass of `InfrastructureError` that a caller can tell apart.
    """
    return error_class(f"{subject} reply unreadable: {detail}")


def read_reply_field(reply: ModelReply, field: str, subject: str) -> Any:
    try:
        return getattr(reply, field)
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        raise reply_unreadable(subject, f"cannot read {field}: {error_message(error)}") from error


def read_text_envelope(reply: ModelReply, subject: str) -> tuple[str, str]:
    """Check the envelope before a caller reads any usage or payload."""
    if not issubclass(type(reply), ModelReply):
        raise reply_unreadable(subject, "expected a ModelReply")
    text = read_reply_field(reply, "text", subject)
    if not issubclass(type(text), str):
        raise reply_unreadable(subject, "text must be a string")
    model = read_reply_field(reply, "model", subject)
    if not issubclass(type(model), str) or str.__len__(model) == 0:
        raise reply_unreadable(subject, "model must be a nonempty string")
    return str.__str__(text), str.__str__(model)


def finite_number(value: object) -> TypeGuard[int | float]:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def read_port_usage(usage: object, subject: str, *, cause_only: bool = False) -> TokenUsage | None:
    """Return the reported counts before ledger rounding and defaulting."""
    if usage is None:
        return None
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
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit) as error:
        if not cause_only:
            raise
        raise reply_unreadable(subject, "invalid usage") from error
    except BaseException as error:
        detail = "invalid usage" if cause_only else f"invalid usage: {error_message(error)}"
        raise reply_unreadable(subject, detail) from error
    return TokenUsage(input_tokens, output_tokens, cached_input_tokens, reasoning_tokens, cost)


def record_reply_usage(
    ctx: TrialContext, usage: object, subject: str, *, cause_only: bool = False
) -> None:
    """Validate port data before recording it; core still owns cumulative usage errors."""
    checked = read_port_usage(usage, subject, cause_only=cause_only)
    if checked is None:
        return
    ctx.add_usage(
        checked.input_tokens,
        checked.output_tokens,
        cached_input_tokens=checked.cached_input_tokens,
        reasoning_tokens=checked.reasoning_tokens,
        cost=checked.cost,
    )


def read_object(text: str, structured: Any, subject: str) -> dict[str, Any]:
    """Read the reply object, requiring agreement when the client supplies both forms."""
    if structured is None:
        return _read_text_object(text, subject)
    parsed = None if text == "" else _read_text_object(text, subject)
    if not isinstance(structured, dict):
        raise reply_unreadable(subject, "structured output is not a JSON object")
    if parsed is not None:
        try:
            matches = _same_json(parsed, structured)
        except (RuntimeError, TypeError, ValueError) as error:
            raise reply_unreadable(subject, "cannot compare reply payloads") from error
        if not matches:
            raise reply_unreadable(subject, "text and structured output must match")
        return parsed
    return structured


def _same_json(parsed: object, structured: object) -> bool:
    """Walk only the parsed tree. The untrusted payload can share objects or contain cycles."""
    pending = [(parsed, structured)]
    while pending:
        left, right = pending.pop()
        if left is right:
            continue
        if isinstance(left, dict):
            if not _compare_object(left, right, pending):
                return False
        elif isinstance(left, list):
            if not _compare_array(left, right, pending):
                return False
        elif not _same_scalar(left, right):
            return False
    return True


def _compare_object(
    left: dict[str, object], right: object, pending: list[tuple[object, object]]
) -> bool:
    if not issubclass(type(right), dict):
        return False
    fields = cast("dict[object, object]", right)
    if len(left) != dict.__len__(fields):
        return False
    unmatched = set(left)
    for key, value in dict.items(fields):
        if not issubclass(type(key), str):
            return False
        name = str.__str__(cast(str, key))
        if name not in unmatched:
            return False
        unmatched.remove(name)
        pending.append((left[name], value))
    return True


def _compare_array(left: list[object], right: object, pending: list[tuple[object, object]]) -> bool:
    kind = type(right)
    values: Iterator[object]
    if issubclass(kind, list):
        array = cast("list[object]", right)
        size, values = list.__len__(array), list.__iter__(array)
    elif issubclass(kind, tuple):
        items = cast("tuple[object, ...]", right)
        size, values = tuple.__len__(items), tuple.__iter__(items)
    else:
        return False
    if len(left) != size:
        return False
    pending.extend(zip(left, values, strict=True))
    return True


def _same_scalar(left: object, right: object) -> bool:
    kind = type(right)
    if isinstance(left, str):
        return issubclass(kind, str) and left == str.__str__(cast(str, right))
    if isinstance(left, int | float) and not isinstance(left, bool):
        if issubclass(kind, float):
            return _double(left) == float.__float__(cast(float, right))
        if kind is not bool and issubclass(kind, int):
            return _double(left) == _double(int.__int__(cast(int, right)))
    return False


def _double(value: int | float) -> float:
    try:
        return float(value)
    except OverflowError:
        return math.inf if value > 0 else -math.inf


def _read_text_object(text: str, subject: str) -> dict[str, Any]:
    text = trim_text(text)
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
