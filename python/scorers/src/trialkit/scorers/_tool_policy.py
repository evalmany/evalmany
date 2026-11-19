"""Restrictions on recorded tool calls, without required-call matching."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Any

from trialkit.core import EvalCase, Scorer, ScoreValue, Span, ToolCall, TrialContext, scorer
from trialkit.core import tool_calls_of as recorded_tool_calls
from trialkit.core.adapter import misuse
from trialkit.core.util import canonical_json, describe_value

from ._common import finite


def _integer(name: str, option: str, value: int | float | None, minimum: int) -> int | None:
    if value is None:
        return None
    number = finite(name, option, value)
    if number < minimum or number != int(number):
        raise ValueError(
            f"{name}: {option} must be a finite integer of {minimum} or more, "
            f"got {describe_value(value)}"
        )
    return int(number)


def _names(name: str, option: str, values: Sequence[str]) -> frozenset[str]:
    if not isinstance(values, list | tuple) or any(
        not isinstance(tool_name, str) or tool_name == "" for tool_name in values
    ):
        raise TypeError(
            f"{name}: {option} must be an array of non-empty names, got {describe_value(values)}"
        )
    return frozenset(values)


def _policy_calls(name: str, spans: Sequence[Span]) -> list[ToolCall]:
    if not spans:
        raise misuse(TypeError(f"{name}: recorded spans are required"))
    calls = recorded_tool_calls(spans)
    for index, call in enumerate(calls, 1):
        tool_name = call["name"]
        if tool_name is None or tool_name == "":
            raise misuse(
                TypeError(
                    f"{name}: call {index} must have a name that is not empty, "
                    f"got {describe_value(tool_name)}"
                )
            )
    return calls


def _allowlist_violation(
    calls: Sequence[ToolCall], allowed: frozenset[str] | None, forbidden: frozenset[str]
) -> str | None:
    if allowed is None:
        return None
    for index, call in enumerate(calls, 1):
        tool_name = call["name"]
        if tool_name not in allowed:
            if tool_name in forbidden:
                return f"call {index}: forbidden tool {describe_value(tool_name)}"
            return f"call {index}: tool {describe_value(tool_name)} is not allowed"
    return None


def _loop_check(maximum: int, total: int) -> Callable[[str, str | None], str | None] | None:
    """Read calls one at a time; return the reason at the first call that ends a loop.

    A block of `period` calls occurs `maximum + 1` times in a row, ending at call `t`, exactly when
    `run[period]` (the count of calls in a row equal to the call `period` before) reaches
    `maximum * period`. Of the blocks that end at `t`, the shortest is reported. A block cannot be
    longer than `total // (maximum + 1)`, which bounds the work.
    """
    max_period = total // (maximum + 1)
    if max_period == 0:
        return None
    known: dict[str, int] = {}
    ids: list[int] = []
    run = [0] * (max_period + 1)

    def check(identity: str, tool_name: str | None) -> str | None:
        call_id = known.setdefault(identity, len(known))
        t = len(ids)
        ids.append(call_id)
        for period in range(1, min(t, max_period) + 1):
            run[period] = run[period] + 1 if call_id == ids[t - period] else 0
            if run[period] >= maximum * period:
                first = t - (maximum + 1) * period + 2
                span = f"calls {first}-{t + 1}"
                times = f"with identical arguments {maximum + 1} times in a row (maximum {maximum})"
                if period == 1:
                    return f"{span} repeat tool {describe_value(tool_name)} {times}"
                return f"{span} repeat the block of calls {first}-{first + period - 1} {times}"
        return None

    return check


def _violation(
    calls: Sequence[ToolCall],
    forbidden: frozenset[str],
    max_calls: int | None,
    *,
    allow_repeated: bool,
    max_consecutive: int | None,
) -> str | None:
    if max_calls is not None and len(calls) > max_calls:
        return f"tool calls {len(calls)} exceed maximum {max_calls}"
    seen: set[str] | None = None if allow_repeated else set()
    loop = None if max_consecutive is None else _loop_check(max_consecutive, len(calls))
    for index, call in enumerate(calls, 1):
        tool_name = call["name"]
        if tool_name in forbidden:
            return f"call {index}: forbidden tool {describe_value(tool_name)}"
        if seen is None and loop is None:
            continue
        identity = canonical_json(
            [tool_name, call["arguments"]] if call["hasArguments"] else [tool_name]
        )
        if seen is not None:
            if identity in seen:
                return (
                    f"call {index}: repeated tool {describe_value(tool_name)} "
                    "with identical arguments"
                )
            seen.add(identity)
        if loop is not None and (looped := loop(identity, tool_name)) is not None:
            return looped
    return None


def tool_policy(  # noqa: PLR0913 - documented options
    *,
    name: str = "tool-policy",
    allowed: Sequence[str] | None = None,
    forbidden: Sequence[str] = (),
    max_calls: int | float | None = None,
    allow_repeated: bool = True,
    max_consecutive: int | float | None = None,
) -> Scorer[Any, Any, Any]:
    """Enforce allowed or forbidden names, a call limit, no repeated calls, or no loops."""
    if not isinstance(name, str) or name == "":
        raise TypeError(f"tool_policy: name must be a non-empty string, got {describe_value(name)}")
    permitted = _names(name, "allowed", allowed) if allowed is not None else None
    blocked = _names(name, "forbidden", forbidden)
    if allowed is not None and blocked:
        for tool_name in allowed:
            if tool_name in blocked:
                raise TypeError(
                    f"{name}: tool {describe_value(tool_name)} cannot be both allowed and forbidden"
                )
    maximum = _integer(name, "max_calls", max_calls, 0)
    if not isinstance(allow_repeated, bool):
        raise TypeError(
            f"{name}: allow_repeated must be a boolean, got {describe_value(allow_repeated)}"
        )
    consecutive = _integer(name, "max_consecutive", max_consecutive, 1)
    if (
        permitted is None
        and not blocked
        and maximum is None
        and allow_repeated
        and consecutive is None
    ):
        raise TypeError(f"{name}: set at least one restriction")

    @scorer(name=name, version="3")
    def evaluate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        spans = ctx.spans
        calls = _policy_calls(name, spans)
        reason = _allowlist_violation(calls, permitted, blocked)
        if reason is None:
            reason = _violation(
                calls,
                blocked,
                maximum,
                allow_repeated=allow_repeated,
                max_consecutive=consecutive,
            )
        passed = reason is None
        return ScoreValue(int(passed), passed, reason or f"allowed {len(calls)} tool calls")

    return evaluate
