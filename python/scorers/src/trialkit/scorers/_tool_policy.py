"""Restrictions on recorded tool calls, without required-call matching."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from trialkit.core import EvalCase, Scorer, ScoreValue, Span, ToolCall, TrialContext, scorer
from trialkit.core import tool_calls as recorded_tool_calls
from trialkit.core.adapter import misuse
from trialkit.core.util import canonical_json, describe_value

from ._common import finite


def _maximum(name: str, value: int | float | None) -> int | None:
    if value is None:
        return None
    number = finite(name, "max_calls", value)
    if number < 0 or number != int(number):
        raise ValueError(
            f"{name}: max_calls must be a finite integer of 0 or more, got {describe_value(value)}"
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


def _violation(
    calls: Sequence[ToolCall],
    spans: Sequence[Span],
    forbidden: frozenset[str],
    max_calls: int | None,
    *,
    allow_repeated: bool,
) -> str | None:
    if max_calls is not None and len(calls) > max_calls:
        return f"tool calls {len(calls)} exceed maximum {max_calls}"
    seen: set[str] | None = None if allow_repeated else set()
    for index, call in enumerate(calls, 1):
        tool_name = call["name"]
        if tool_name in forbidden:
            return f"call {index}: forbidden tool {describe_value(tool_name)}"
        if seen is None:
            continue
        attributes = spans[call["index"]]["attributes"]
        identity = canonical_json(
            [tool_name, call["arguments"]]
            if "gen_ai.tool.call.arguments" in attributes
            else [tool_name]
        )
        if identity in seen:
            return (
                f"call {index}: repeated tool {describe_value(tool_name)} with identical arguments"
            )
        seen.add(identity)
    return None


def tool_policy(
    *,
    name: str = "tool-policy",
    allowed: Sequence[str] | None = None,
    forbidden: Sequence[str] = (),
    max_calls: int | float | None = None,
    allow_repeated: bool = True,
) -> Scorer[Any, Any, Any]:
    """Enforce allowed or forbidden names, a call limit, or no repeated calls."""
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
    maximum = _maximum(name, max_calls)
    if not isinstance(allow_repeated, bool):
        raise TypeError(
            f"{name}: allow_repeated must be a boolean, got {describe_value(allow_repeated)}"
        )
    if permitted is None and not blocked and maximum is None and allow_repeated:
        raise TypeError(f"{name}: set at least one restriction")

    @scorer(name=name, version="2")
    def evaluate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        spans = ctx.spans
        calls = _policy_calls(name, spans)
        reason = _allowlist_violation(calls, permitted, blocked)
        if reason is None:
            reason = _violation(calls, spans, blocked, maximum, allow_repeated=allow_repeated)
        passed = reason is None
        return ScoreValue(int(passed), passed, reason or f"allowed {len(calls)} tool calls")

    return evaluate
