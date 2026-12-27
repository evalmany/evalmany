"""Score tool calls, using recorded spans before the task output."""

from __future__ import annotations

import json
from collections.abc import Callable, Iterator, Mapping
from typing import Any, Literal

from evalmany.core import (
    EvalCase,
    Scorer,
    ScoreValue,
    ToolCall,
    TrialContext,
    is_infrastructure_error,
    scorer,
)
from evalmany.core.util import canonical_json, describe_value

from ._common import UNSET, check_name, expected_from, pick, recorded_calls

_SPAN_ERROR = object()
# Ordered successes scan the lists once. Mismatches use a longest common subsequence
# for credit. `any` searches for a maximum assignment and has a lower limit.
_MAX_CALLS = 2_000
_MAX_ANY_CALLS = 256
_CallSource = Literal["expected", "output", "conversation"]


def _call_entries(
    label: str, value: Any, limit: tuple[int, str]
) -> Iterator[tuple[str, Mapping[Any, Any]]]:
    if not isinstance(value, list | tuple):
        raise TypeError(f"{label} must be an array of tool calls, got {describe_value(value)}")
    maximum, note = limit
    count = len(value)
    if count > maximum:
        raise ValueError(f"{label} must have at most {maximum} calls{note}, got {count}")
    for index, call in enumerate(value, 1):
        if index > maximum:
            raise ValueError(
                f"{label} must have at most {maximum} calls{note}, got at least {index}"
            )
        where = f"{label} call {index}"
        if not isinstance(call, Mapping):
            raise TypeError(f"{where} must be an object with a name, got {describe_value(call)}")
        yield where, call


def _call(
    where: str, call: Mapping[Any, Any], modes: tuple[str, str], source: _CallSource
) -> dict[str, Any]:
    tool_name = call.get("name")
    if not isinstance(tool_name, str) or not tool_name:
        raise TypeError(
            f"{where} must have a name that is not empty, got {describe_value(tool_name)}"
        )
    conversation = source == "conversation"
    place = f"{where} ({tool_name})"
    args_key = "arguments" if conversation else "args"
    return {
        "name": tool_name,
        "args": {} if modes[0] == "ignore" else _args(place, call.get(args_key, {})),
        "result": (
            UNSET
            if modes[1] == "ignore" or conversation
            else _result(place, call, required=source == "expected")
        ),
        "error": call.get(_SPAN_ERROR) is True,
    }


def _args(where: str, raw: Any) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise TypeError(f"{where}: args must be an object, got {describe_value(raw)}")
    try:
        parsed = json.loads(canonical_json(raw))
    except (TypeError, ValueError) as error:
        if is_infrastructure_error(error):
            raise
        raise TypeError(f"{where}: args are not JSON: {error}") from error
    if not isinstance(parsed, dict):
        raise TypeError(f"{where}: args must be an object after JSON conversion")
    return parsed


def _result(where: str, call: Mapping[Any, Any], *, required: bool) -> Any:
    try:
        result = call["result"]
    except KeyError as error:
        if is_infrastructure_error(error):
            raise
        if required:
            raise TypeError(f"{where}: result is required when results are compared") from None
        return UNSET
    try:
        return json.loads(canonical_json(result))
    except (TypeError, ValueError) as error:
        if is_infrastructure_error(error):
            raise
        raise TypeError(f"{where}: result is not JSON: {error}") from error


def _matches(want: Any, got: Any, *, subset: bool) -> bool:
    pending = [(want, got)]
    while pending:
        expected, actual = pending.pop()
        if isinstance(expected, dict) and isinstance(actual, dict):
            if not subset and len(expected) != len(actual):
                return False
            for key, value in expected.items():
                if key not in actual:
                    return False
                pending.append((value, actual[key]))
        elif isinstance(expected, list) and isinstance(actual, list):
            if len(expected) != len(actual):
                return False
            pending.extend(zip(expected, actual, strict=True))
        elif isinstance(expected, bool) != isinstance(actual, bool) or expected != actual:
            return False
    return True


def _same_args(want: dict[str, Any], got: dict[str, Any], mode: str) -> bool:
    return want["name"] == got["name"] and (
        mode == "ignore" or _matches(want["args"], got["args"], subset=mode == "subset")
    )


def _same(want: dict[str, Any], got: dict[str, Any], modes: tuple[str, str]) -> bool:
    args, results = modes
    return _same_args(want, got, args) and (
        results == "ignore"
        or (
            not got["error"]
            and got["result"] is not UNSET
            and _matches(want["result"], got["result"], subset=results == "subset")
        )
    )


def _show(call: dict[str, Any], modes: tuple[str, str]) -> str:
    args, results = modes
    text = (
        str(call["name"]) if args == "ignore" else f"{call['name']}({describe_value(call['args'])})"
    )
    if results == "ignore":
        return text
    value = "no recorded result" if call["result"] is UNSET else describe_value(call["result"])
    failure = call["error"]
    status = "span status is error" if failure is True else failure
    error = f" ({status})" if status else ""
    return f"{text} -> {value}{error}"


def _missing_result(
    want: dict[str, Any],
    actual: list[dict[str, Any]],
    modes: tuple[str, str],
    start: int = 0,
) -> str:
    if modes[1] == "ignore":
        return ""
    got = next(
        (
            call
            for index, call in enumerate(actual)
            if index >= start
            and _same_args(want, call, modes[0])
            and (call["error"] or call["result"] is UNSET)
        ),
        None,
    )
    return f"; got {_show(got, modes)}" if got is not None else ""


def _lcs(wanted: list[dict[str, Any]], actual: list[dict[str, Any]], modes: tuple[str, str]) -> int:
    previous = [0] * (len(actual) + 1)
    row = [0] * len(previous)
    for want in wanted:
        for index, got in enumerate(actual):
            row[index + 1] = (
                previous[index] + 1
                if _same(want, got, modes)
                else max(previous[index + 1], row[index])
            )
        previous, row = row, previous
    return previous[-1]


def _assignment(
    wanted: list[dict[str, Any]], actual: list[dict[str, Any]], modes: tuple[str, str]
) -> set[int]:
    owners = [-1] * len(actual)
    matched = [-1] * len(wanted)
    for start in range(len(wanted)):
        parents = [-1] * len(actual)
        queue = [start]
        free = -1
        next_index = 0
        while next_index < len(queue) and free < 0:
            index = queue[next_index]
            next_index += 1
            for at, got in enumerate(actual):
                if parents[at] >= 0 or not _same(wanted[index], got, modes):
                    continue
                parents[at] = index
                owner = owners[at]
                if owner < 0:
                    free = at
                    break
                queue.append(owner)
        while free >= 0:
            index = parents[free]
            previous = matched[index]
            owners[free] = index
            matched[index] = free
            free = previous
    return {owner for owner in owners if owner >= 0}


def _any_mismatch(
    wanted: list[dict[str, Any]],
    actual: list[dict[str, Any]],
    modes: tuple[str, str],
    found: set[int],
) -> str | None:
    for index, want in enumerate(wanted):
        if index not in found:
            return (
                f"expected call {index + 1}, {_show(want, modes)}, not found"
                f"{_missing_result(want, actual, modes)}"
            )
    return None


def _ordered_mismatch(
    wanted: list[dict[str, Any]], actual: list[dict[str, Any]], modes: tuple[str, str]
) -> str | None:
    start = 0
    for index, want in enumerate(wanted):
        at = start
        while at < len(actual) and not _same(want, actual[at], modes):
            at += 1
        if at == len(actual):
            after = f" after call {start}" if start else ""
            return (
                f"expected call {index + 1}, {_show(want, modes)}, not found{after}"
                f"{_missing_result(want, actual, modes, start)}"
            )
        start = at + 1
    return None


def _exact_mismatch(
    wanted: list[dict[str, Any]], actual: list[dict[str, Any]], modes: tuple[str, str]
) -> str | None:
    for index in range(max(len(wanted), len(actual))):
        if index >= len(actual):
            return f"call {index + 1}: expected {_show(wanted[index], modes)}, got no call"
        if index >= len(wanted):
            return f"call {index + 1}: unexpected {_show(actual[index], modes)}"
        if not _same(wanted[index], actual[index], modes):
            return (
                f"call {index + 1}: expected {_show(wanted[index], modes)}, "
                f"got {_show(actual[index], modes)}"
            )
    return None


def _recorded_call(call: ToolCall) -> dict[Any, Any]:
    """A recorded call as the scorer reads a call of the output. An absent argument or result stays
    absent, so that a missing result never matches `None`."""
    item: dict[Any, Any] = {"name": call["name"], _SPAN_ERROR: call.get("error") is True}
    if call["hasArguments"]:
        item["args"] = call["arguments"]
    if call["hasResult"]:
        item["result"] = call["result"]
    return item


def _check_match(name: str, option: str, value: object) -> None:
    if value not in ("equal", "subset", "ignore"):
        raise TypeError(
            f'{name}: {option} must be "equal", "subset" or "ignore", got {describe_value(value)}'
        )


class _CallMatching:
    """The shared reader and comparator; the scorer chooses which calls to compare."""

    def __init__(self, name: str, order: str, args_match: str, results_match: str) -> None:
        if order not in ("exact", "in_order", "any"):
            raise TypeError(
                f'{name}: order must be "exact", "in_order" or "any", got {describe_value(order)}'
            )
        _check_match(name, "args_match", args_match)
        _check_match(name, "results_match", results_match)
        self.name = name
        self.order = order
        self.modes = (args_match, results_match)
        self.compare_results = results_match != "ignore"
        self.limit = (
            (_MAX_ANY_CALLS, ' for the order "any"') if order == "any" else (_MAX_CALLS, "")
        )

    def entries(self, label: str, value: Any) -> Iterator[tuple[str, Mapping[Any, Any]]]:
        return _call_entries(label, value, self.limit)

    def parse(self, where: str, raw: Mapping[Any, Any], source: _CallSource) -> dict[str, Any]:
        return _call(where, raw, self.modes, source)

    def read(self, source: Literal["expected", "output"], value: Any) -> list[dict[str, Any]]:
        entries = self.entries(f"{self.name}: {source}", value)
        return [self.parse(where, raw, source) for where, raw in entries]

    def compare(self, want: list[dict[str, Any]], actual: list[dict[str, Any]]) -> ScoreValue:
        order, modes = self.order, self.modes
        if order == "any":
            found = _assignment(want, actual, modes)
            mismatch = _any_mismatch(want, actual, modes, found)
            hits = len(found)
        else:
            ordered_mismatch = _exact_mismatch if order == "exact" else _ordered_mismatch
            mismatch = ordered_mismatch(want, actual, modes)
            hits = len(want) if mismatch is None else _lcs(want, actual, modes)
        total = max(len(want), len(actual)) if order == "exact" else len(want)
        tally = f"matched {hits} of {total} calls"
        return ScoreValue(
            hits / total if total else 1,
            mismatch is None,
            f"{mismatch}; {tally}" if mismatch else tally,
        )


def tool_calls(  # noqa: PLR0913 - One keyword for each documented scorer option.
    *,
    name: str = "tool-calls",
    order: Literal["exact", "in_order", "any"] = "exact",
    args_match: Literal["equal", "subset", "ignore"] = "equal",
    results_match: Literal["equal", "subset", "ignore"] = "ignore",
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    """Compare call names, JSON arguments and optional JSON results without parsing strings."""
    check_name("tool_calls", name)
    matching = _CallMatching(name, order, args_match, results_match)

    def check(value: Any) -> list[dict[str, Any]]:
        calls = matching.read("expected", value)
        if not calls and order != "exact":
            raise TypeError(f'{name}: expected needs at least one call for the order "{order}"')
        return calls

    wanted = expected_from(name, expected, check)

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        want = wanted(case)
        spans = ctx.spans
        calls = recorded_calls(name, spans) if spans else []
        if calls:
            values = [_recorded_call(call) for call in calls]
        else:
            values = pick(raw, output)
            if spans and not isinstance(values, list | tuple):
                values = []
        return matching.compare(want, matching.read("output", values))

    return compare
