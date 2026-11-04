"""Score tool calls, using recorded spans before the task output."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from typing import Any

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core import tool_calls as recorded_tool_calls
from trialkit.core.util import canonical_json, describe_value

from ._common import UNSET, expected_from, pick


def _calls(name: str, label: str, value: Any, args: str) -> list[dict[str, Any]]:
    if not isinstance(value, list | tuple):
        raise TypeError(
            f"{name}: {label} must be an array of tool calls, got {describe_value(value)}"
        )
    calls = []
    for index, call in enumerate(value, 1):
        where = f"{name}: {label} call {index}"
        if not isinstance(call, Mapping):
            raise TypeError(f"{where} must be an object with a name, got {describe_value(call)}")
        tool_name = call.get("name")
        if not isinstance(tool_name, str) or not tool_name:
            raise TypeError(
                f"{where} must have a name that is not empty, got {describe_value(tool_name)}"
            )
        raw = call.get("args", {})
        if args == "ignore":
            parsed: dict[str, Any] = {}
        else:
            if not isinstance(raw, Mapping):
                raise TypeError(
                    f"{where} ({tool_name}): args must be an object, got {describe_value(raw)}"
                )
            try:
                parsed = json.loads(canonical_json(raw))
            except (TypeError, ValueError) as error:
                raise TypeError(f"{where} ({tool_name}): args are not JSON: {error}") from error
        calls.append({"name": tool_name, "args": parsed})
    return calls


def _matches(want: Any, got: Any, *, subset: bool) -> bool:
    if isinstance(want, dict) and isinstance(got, dict):
        return (subset or len(want) == len(got)) and all(
            key in got and _matches(value, got[key], subset=subset) for key, value in want.items()
        )
    if isinstance(want, list) and isinstance(got, list):
        return len(want) == len(got) and all(
            _matches(a, b, subset=subset) for a, b in zip(want, got, strict=True)
        )
    return isinstance(want, bool) == isinstance(got, bool) and bool(want == got)


def _same(want: dict[str, Any], got: dict[str, Any], mode: str) -> bool:
    return want["name"] == got["name"] and (
        mode == "ignore" or _matches(want["args"], got["args"], subset=mode == "subset")
    )


def _show(call: dict[str, Any], mode: str) -> str:
    return (
        str(call["name"]) if mode == "ignore" else f"{call['name']}({describe_value(call['args'])})"
    )


def _lcs(wanted: list[dict[str, Any]], actual: list[dict[str, Any]], mode: str) -> int:
    previous = [0] * (len(actual) + 1)
    for want in wanted:
        row = [0]
        for index, got in enumerate(actual):
            row.append(
                previous[index] + 1
                if _same(want, got, mode)
                else max(previous[index + 1], row[index])
            )
        previous = row
    return previous[-1]


def _assignment(wanted: list[dict[str, Any]], actual: list[dict[str, Any]], mode: str) -> set[int]:
    owners = [-1] * len(actual)

    def claim(index: int, seen: set[int]) -> bool:
        for at, got in enumerate(actual):
            if at in seen or not _same(wanted[index], got, mode):
                continue
            seen.add(at)
            if owners[at] < 0 or claim(owners[at], seen):
                owners[at] = index
                return True
        return False

    for index in range(len(wanted)):
        claim(index, set())
    return {owner for owner in owners if owner >= 0}


def _mismatch(
    wanted: list[dict[str, Any]],
    actual: list[dict[str, Any]],
    order: str,
    mode: str,
    found: set[int],
) -> str | None:
    if order == "any":
        for index, want in enumerate(wanted):
            if index not in found:
                return f"expected call {index + 1}, {_show(want, mode)}, not found"
        return None
    if order in ("in_order", "inOrder"):
        return _ordered_mismatch(wanted, actual, mode)
    return _exact_mismatch(wanted, actual, mode)


def _ordered_mismatch(
    wanted: list[dict[str, Any]], actual: list[dict[str, Any]], mode: str
) -> str | None:
    start = 0
    for index, want in enumerate(wanted):
        at = next((i for i in range(start, len(actual)) if _same(want, actual[i], mode)), -1)
        if at < 0:
            after = f" after call {start}" if start else ""
            return f"expected call {index + 1}, {_show(want, mode)}, not found{after}"
        start = at + 1
    return None


def _exact_mismatch(
    wanted: list[dict[str, Any]], actual: list[dict[str, Any]], mode: str
) -> str | None:
    for index in range(max(len(wanted), len(actual))):
        if index >= len(actual):
            return f"call {index + 1}: expected {_show(wanted[index], mode)}, got no call"
        if index >= len(wanted):
            return f"call {index + 1}: unexpected {_show(actual[index], mode)}"
        if not _same(wanted[index], actual[index], mode):
            return (
                f"call {index + 1}: expected {_show(wanted[index], mode)}, "
                f"got {_show(actual[index], mode)}"
            )
    return None


def tool_calls(
    *,
    name: str = "tool-calls",
    order: str = "exact",
    args: str = "equal",
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    if order not in ("exact", "in_order", "inOrder", "any"):
        raise TypeError(
            f'{name}: order must be "exact", "in_order" or "any", got {describe_value(order)}'
        )
    if args not in ("equal", "subset", "ignore"):
        raise TypeError(
            f'{name}: args must be "equal", "subset" or "ignore", got {describe_value(args)}'
        )

    def check(value: Any) -> list[dict[str, Any]]:
        calls = _calls(name, "expected", value, args)
        if not calls and order != "exact":
            raise TypeError(f'{name}: expected needs at least one call for the order "{order}"')
        return calls

    wanted = expected_from(name, expected, check)

    @scorer(name=name, version="2")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        spans = ctx.spans
        if spans:
            projected = recorded_tool_calls(spans)
            values = []
            for call in projected:
                item: dict[str, Any] = {"name": call["name"]}
                if "gen_ai.tool.call.arguments" in spans[call["index"]]["attributes"]:
                    item["args"] = call["arguments"]
                values.append(item)
        else:
            values = pick(raw, output)
        actual = _calls(name, "output", values, args)
        want = wanted(case)
        found = _assignment(want, actual, args) if order == "any" else set()
        hits = len(found) if order == "any" else _lcs(want, actual, args)
        total = max(len(want), len(actual)) if order == "exact" else len(want)
        mismatch = _mismatch(want, actual, order, args, found)
        tally = f"matched {hits} of {total} calls"
        return ScoreValue(
            hits / total if total else 1,
            mismatch is None,
            f"{mismatch}; {tally}" if mismatch else tally,
        )

    return compare
