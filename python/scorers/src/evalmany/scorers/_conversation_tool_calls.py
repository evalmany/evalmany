"""Score the tool calls of pinned assistant turns and of the remaining turns."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from typing import Any, Literal, NamedTuple

from evalmany.core import (
    EvalCase,
    Scorer,
    ScoreValue,
    TrialContext,
    is_infrastructure_error,
    scorer,
)
from evalmany.core.adapter import misuse
from evalmany.core.internal import is_well_formed
from evalmany.core.util import describe_value, error_message, trim_text

from ._common import UNSET, check_name, expected_from, pick, unit
from ._tool_calls import _CallMatching

_Call = dict[str, Any]
_Groups = dict[int | None, list[_Call]]


class _Check(NamedTuple):
    turn: int | None
    wanted: list[_Call]
    actual: list[_Call]


def conversation_tool_calls(  # noqa: PLR0913 - One keyword for each documented scorer option.
    *,
    name: str = "conversation-tool-calls",
    order: Literal["exact", "in_order", "any"] = "any",
    args_match: Literal["equal", "subset", "ignore"] = "ignore",
    results_match: Literal["equal", "subset", "ignore"] = "ignore",
    threshold: float = 0.5,
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    """Compare tool calls with expectations, by zero-based turn index when pinned."""
    check_name("conversation_tool_calls", name)
    unit(name, "threshold", threshold)
    if output is not None and not callable(output):
        raise TypeError(f"{name}: output must be a function, got {describe_value(output)}")
    matching = _CallMatching(name, order, args_match, results_match)
    wanted = expected_from(name, expected, lambda value: _expected_groups(name, value, matching))
    cutoff = threshold - 1e-12

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, _ctx: TrialContext) -> ScoreValue:
        groups = wanted(case)
        try:
            checks = _conversation_checks(pick(raw, output), groups, matching)
        except Exception as error:
            if is_infrastructure_error(error):
                raise
            message = f"{name}: invalid conversation for case {case.id}: {error_message(error)}"
            raise misuse(TypeError(message)) from error
        return _score_checks(checks, matching, cutoff)

    return compare


def _expected_groups(name: str, value: Any, matching: _CallMatching) -> _Groups:
    groups: _Groups = {}
    for where, raw in matching.entries(f"{name}: expected", value):
        call = matching.parse(where, raw, "expected")
        turn = raw.get("turn", UNSET)
        if turn is UNSET:
            index = None
        elif (
            isinstance(turn, bool)
            or not isinstance(turn, int | float)
            or not 0 <= turn <= 2**53 - 1
            or turn != int(turn)
        ):
            raise TypeError(
                f"{where}: turn must be a non-negative safe integer, got {describe_value(turn)}"
            )
        else:
            index = int(turn)
        group = groups.get(index)
        if group is None:
            groups[index] = [call]
        else:
            group.append(call)
    if not groups:
        raise TypeError(f"{name}: expected needs at least one call")
    return groups


def _turns_of(value: Any, pins: Iterable[int | None]) -> list[Any] | tuple[Any, ...]:
    turns = value.get("turns") if isinstance(value, Mapping) else None
    if not isinstance(turns, list | tuple) or not turns:
        raise TypeError("turns must be a nonempty array; return a conversation")
    for pin in pins:
        if pin is not None and pin >= len(turns):
            raise TypeError(
                f"turn {pin} is out of range for {len(turns)} turns; "
                "use a zero-based assistant index"
            )
    return turns


def _checked_role(
    turn: Mapping[str, Any], index: int, pin: list[_Call] | None, *, has_user: bool
) -> str:
    role = turn.get("role")
    if not isinstance(role, str) or role not in ("assistant", "user", "tool"):
        raise TypeError(
            f"turn {index} role must be user, assistant or tool, got {describe_value(role)}"
        )
    if pin is not None and role != "assistant":
        raise TypeError(f"turn {index} must be an assistant turn to pin a call")
    if role == "assistant" and not has_user:
        raise TypeError(f"assistant turn {index} needs a preceding user turn")
    if role != "assistant" and "toolCalls" in turn:
        raise TypeError(f"turn {index} toolCalls belong to assistant turns")
    return role


def _conversation_checks(value: Any, wanted: _Groups, matching: _CallMatching) -> list[_Check]:
    turns = _turns_of(value, wanted)
    by_id: dict[str, _Call] | None = {} if matching.compare_results else None
    unpinned = wanted.get(None)
    pool = _Check(None, unpinned, []) if unpinned is not None else None
    checks: list[_Check] = []
    maximum, note = matching.limit
    has_user = False
    assistant = False
    count = 0
    for index, turn in enumerate(turns):
        if not isinstance(turn, Mapping):
            raise TypeError(f"turn {index} must be an object, got {describe_value(turn)}")
        pin = wanted.get(index)
        match _checked_role(turn, index, pin, has_user=has_user):
            case "user":
                has_user = True
                continue
            case "tool":
                if by_id is not None:
                    _record_result(index, turn, by_id)
                continue
        assistant = True
        actual = pool.actual if pool is not None else None
        if pin is not None:
            actual = []
            checks.append(_Check(index, pin, actual))
        raw_calls = turn.get("toolCalls", ())
        for where, raw in matching.entries(f"output turn {index}", raw_calls):
            count += 1
            if count > maximum:
                raise ValueError(
                    f"conversation must have at most {maximum} calls{note}, got at least {count}"
                )
            call = matching.parse(where, raw, "conversation")
            if by_id is not None:
                _index_call(where, raw.get("id"), call, by_id)
            if actual is not None:
                actual.append(call)
    if not assistant:
        raise TypeError("turns must include at least one assistant turn")
    if pool is not None:
        checks.append(pool)
    return checks


def _index_call(where: str, call_id: Any, call: _Call, by_id: dict[str, _Call]) -> None:
    if not isinstance(call_id, str) or not trim_text(call_id) or call_id in by_id:
        raise TypeError(
            f"{where}: id must be unique and nonblank when comparing results, "
            f"got {describe_value(call_id)}"
        )
    by_id[call_id] = call


def _record_result(index: int, turn: Mapping[str, Any], by_id: dict[str, _Call]) -> None:
    call_id, status, content = turn.get("callId"), turn.get("status"), turn.get("content")
    call = by_id.get(call_id) if isinstance(call_id, str) else None
    if call is None:
        raise TypeError(
            f"turn {index} callId must name an earlier call, got {describe_value(call_id)}"
        )
    if status not in ("ok", "error"):
        raise TypeError(f"turn {index} status must be ok or error, got {describe_value(status)}")
    if not isinstance(content, str) or not is_well_formed(content):
        raise TypeError(
            f"turn {index} content must be a string without lone surrogates, "
            f"got {describe_value(content)}"
        )
    call["result"] = content
    call["error"] = f"tool turn {index} result is an error" if status == "error" else False


def _score_checks(checks: list[_Check], matching: _CallMatching, cutoff: float) -> ScoreValue:
    total = 0.0
    matched = 0
    first = None
    for turn, wanted, actual in checks:
        result = matching.compare(wanted, actual)
        total += result.value
        if result.passed:
            matched += 1
        elif first is None:
            label = "unpinned calls" if turn is None else f"turn {turn}"
            first = f"{label}: {result.reason}"
    value = total / len(checks)
    tally = f"{matched} of {len(checks)} tool checks matched"
    return ScoreValue(value, value >= cutoff, tally if first is None else f"{tally}; {first}")
