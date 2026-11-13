"""Shared scorer verdicts, result validation and bounded, stack-safe comparisons."""

from __future__ import annotations

import asyncio
import inspect
import json
import sys
from collections.abc import Awaitable, Callable, Iterator
from pathlib import Path
from typing import Any, Literal, Self

import pytest

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext
from trialkit.core.errors import is_misuse
from trialkit.scorers import edit_distance, exact, numeric, schema, set_match, tool_calls
from trialkit.scorers._text import _distance

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/scorers.json").read_text("utf-8")
)
FACTORIES: dict[str, Callable[..., Scorer[Any, Any, Any]]] = {
    "exact": exact,
    "numeric": numeric,
    "setMatch": set_match,
    "editDistance": edit_distance,
}


def context() -> TrialContext:
    return TrialContext("c", 1, lambda *_: None)


def score(
    selected: Scorer[Any, Any, Any], case: EvalCase[Any, Any], output: Any, ctx: TrialContext
) -> ScoreValue:
    result = selected.score(case, output, ctx)
    if inspect.isawaitable(result):

        async def resolve(awaitable: Awaitable[ScoreValue]) -> ScoreValue:
            return await awaitable

        return asyncio.run(resolve(result))
    return result


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["why"])
def test_shared_scorer_contract(row: dict[str, Any]) -> None:
    options = {
        {"ignoreCase": "ignore_case"}.get(key, key): value
        for key, value in row.get("options", {}).items()
    }
    scorer = FACTORIES[row["scorer"]](**options)
    case: EvalCase[Any, Any] = EvalCase("c", "q", row.get("expected"))
    if "error" in row:
        with pytest.raises(TypeError) as caught:
            score(scorer, case, row["output"], context())
        assert is_misuse(caught.value)
        assert str(caught.value) == row["error"]
    else:
        result = score(scorer, case, row["output"], context())
        assert {"value": result.value, "pass": result.passed, "reason": result.reason} == {
            key: row[key] for key in ("value", "pass", "reason")
        }


@pytest.mark.parametrize(
    "result",
    [
        False,
        0,
        "",
        None,
        [],
        [{"message": "bad"}],
        {},
        {"issues": "bad"},
        {"issues": [None]},
        {"issues": [{"message": 1}]},
        {"issues": [{"message": "bad", "path": [None]}]},
        {"issues": [{"message": "bad", "path": [{"key": {}}]}]},
    ],
)
def test_schema_refuses_malformed_validator_results_as_misuse(result: Any) -> None:
    scorer = schema(schema=lambda _: result)
    with pytest.raises(TypeError) as caught:
        score(scorer, EvalCase("c", "q"), 1, context())
    assert is_misuse(caught.value)
    assert "schema: validator returned" in str(caught.value)


@pytest.mark.parametrize("result", [{"value": 1}, {"issues": None}])
def test_schema_accepts_a_callable_and_optional_issues(result: dict[str, Any]) -> None:
    scorer = schema(schema=lambda _: result)
    assert score(scorer, EvalCase("c", "q"), 1, context()).passed


class ArkLikeError:
    """An error that is a class instance with a `message` getter, as an ArkType error is."""

    def __init__(self, message: str, *path: str | int) -> None:
        self._message = message
        self.path = list(path)

    @property
    def message(self) -> str:
        return self._message


class ArkLikeFailure(list[ArkLikeError]):
    """A failure that is a list of errors and its own `issues`, as ArkType returns it."""

    @property
    def issues(self) -> Self:
        return self


def test_schema_fails_with_the_messages_of_a_class_based_failure() -> None:
    failure = ArkLikeFailure(
        [
            ArkLikeError("must be a string", "name"),
            ArkLikeError("must be a number", "items", 0),
            ArkLikeError("must be an object"),
        ]
    )
    result = score(schema(schema=lambda _: failure), EvalCase("c", "q"), {}, context())
    assert (result.value, result.passed, result.reason) == (
        0,
        False,
        "expected output to match the schema; 3 issues: name: must be a string; "
        "items.0: must be a number; must be an object",
    )


def test_schema_lists_at_most_five_issues_of_a_class_based_failure() -> None:
    failure = ArkLikeFailure([ArkLikeError(f"bad {index}", index) for index in range(7)])
    result = score(schema(schema=lambda _: failure), EvalCase("c", "q"), {}, context())
    reason = result.reason or ""
    assert "7 issues: 0: bad 0; 1: bad 1" in reason
    assert "4: bad 4; and 2 more" in reason
    assert "bad 5" not in reason


def test_schema_passes_a_class_based_success_that_has_a_value() -> None:
    class Success:
        @property
        def value(self) -> int:
            return 42

    assert score(schema(schema=lambda _: Success()), EvalCase("c", "q"), {}, context()).passed


def test_exact_does_not_recurse_over_user_values() -> None:
    left: Any = "VALUE"
    right: Any = "value"
    for _ in range(150):
        left, right = [left], [right]
    scorer = exact(ignore_case=True)
    case: EvalCase[Any, Any] = EvalCase("c", "q", right)
    ctx = context()
    previous = sys.getrecursionlimit()
    try:
        sys.setrecursionlimit(200)
        assert score(scorer, case, left, ctx).passed
    finally:
        sys.setrecursionlimit(previous)


def test_exact_refuses_excess_depth_without_recursing() -> None:
    value: Any = None
    for _ in range(501):
        value = [value]
    with pytest.raises(ValueError, match="at most 500 levels"):
        score(exact(), EvalCase("c", "q", value), value, context())


def test_exact_reports_the_first_member_that_is_not_json() -> None:
    # The first problem in the order of the text decides; TypeScript reports the same member.
    with pytest.raises(TypeError, match=r"got set$"):
        score(exact(), EvalCase("c", "q", {"a": 1, "b": 1}), {"a": set(), "b": b"x"}, context())
    with pytest.raises(TypeError, match=r"got bytes$"):
        score(exact(), EvalCase("c", "q", [1, 1]), [b"x", set()], context())
    # The difference at the first position ends the comparison before the second one is read.
    pairs = [([1, set()], [2, set()]), ({"a": 1, "b": set()}, {"a": 2, "b": set()})]
    for output, expected in pairs:
        assert not score(exact(), EvalCase("c", "q", expected), output, context()).passed


@pytest.mark.parametrize("row", FIXTURE["toolCallLimits"], ids=lambda row: row["why"])
def test_tool_calls_refuse_one_call_more_than_the_limit(row: dict[str, Any]) -> None:
    # `exact` and `in_order` compare each pair of calls once. With `any`, the scorer searches for
    # the best assignment of the calls of the output to the expected calls, and the work grows with
    # the cube of the lists. The shared fixture pins both limits and the messages.
    options: dict[str, Any] = {
        key: "in_order" if value == "inOrder" else value for key, value in row["options"].items()
    }
    call = {"name": "tool", "args": {}, "result": {}}
    over = [call] * (row["limit"] + 1)
    expected_message = row["message"].replace("output", "expected")
    with pytest.raises(ValueError, match="at most") as created:
        tool_calls(**options, expected=over)
    assert str(created.value) == expected_message
    scorer = tool_calls(**options)
    with pytest.raises(ValueError, match="at most") as refused_output:
        score(scorer, EvalCase("c", "q", [call]), over, context())
    assert str(refused_output.value) == row["message"]
    with pytest.raises((TypeError, ValueError), match="at most") as refused_expected:
        score(scorer, EvalCase("c", "q", over), [call], context())
    assert str(refused_expected.value) == expected_message
    # The limit itself is accepted. One expected call keeps the work of the cheap orders small.
    assert score(scorer, EvalCase("c", "q", [call]), over[1:], context()).value > 0


@pytest.mark.parametrize(
    ("order", "args"),
    [("exact", "equal"), ("in_order", "equal"), ("exact", "subset"), ("in_order", "subset")],
)
def test_tool_calls_scores_300_calls_with_the_cheap_orders(
    order: Literal["exact", "in_order"], args: Literal["equal", "subset"]
) -> None:
    calls = [{"name": "tool", "args": {"index": index}} for index in range(300)]
    scorer = tool_calls(order=order, args=args)
    result = score(scorer, EvalCase("c", "q", calls), calls, context())
    assert (result.value, result.passed, result.reason) == (1, True, "matched 300 of 300 calls")


def test_tool_calls_compares_two_lists_of_2000_calls_once() -> None:
    # Every pair of calls is compared: 4 million pairs, about 2 s. The test has no time bound.
    calls = [{"name": "tool", "args": {"index": index}} for index in range(2000)]
    result = score(tool_calls(), EvalCase("c", "q", calls), calls, context())
    assert (result.value, result.passed, result.reason) == (1, True, "matched 2000 of 2000 calls")


def test_tool_calls_scores_a_recorded_trajectory_of_300_calls() -> None:
    ctx = context()
    for index in range(300):
        ctx.span(
            {
                "name": "execute_tool lookup",
                "spanId": f"tool-{index}",
                "attributes": {
                    "gen_ai.operation.name": "execute_tool",
                    "gen_ai.tool.name": "lookup",
                },
                "status": "ok",
            }
        )
    case: EvalCase[Any, Any] = EvalCase("c", "q")
    cheap = tool_calls(expected=[{"name": "lookup"}] * 300)
    result = score(cheap, case, None, ctx)
    assert (result.value, result.passed, result.reason) == (1, True, "matched 300 of 300 calls")
    search = tool_calls(order="any", expected=[{"name": "lookup"}])
    with pytest.raises(ValueError, match="at most 256 calls"):
        score(search, case, None, ctx)


def test_tool_assignment_does_not_use_the_python_stack() -> None:
    calls = [{"name": "tool", "args": {}}] * 160
    scorer = tool_calls(order="any", args="subset", expected=calls)
    case: EvalCase[Any, Any] = EvalCase("c", "q")
    ctx = context()
    previous = sys.getrecursionlimit()
    try:
        sys.setrecursionlimit(150)
        assert score(scorer, case, calls, ctx).passed
    finally:
        sys.setrecursionlimit(previous)


def test_bit_parallel_distance_matches_a_small_reference() -> None:
    def reference(a: str, b: str) -> int:
        previous = list(range(len(b) + 1))
        for i, ca in enumerate(a, 1):
            row = [i]
            for j, cb in enumerate(b, 1):
                row.append(min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (ca != cb)))
            previous = row
        return previous[-1]

    strings = ["", "a", "ab", "ba", "😀a", "kitten", "sitting", "a" * 65, "ab" * 40]
    for left in strings:
        for right in strings:
            assert _distance(left, right) == reference(left, right)
    assert _distance("a" * 10000, "b" * 10000) == 10000


def test_distance_work_does_not_scale_as_a_python_quadratic_loop() -> None:
    # Count Python character work, not elapsed CPU ticks or the cost of C bigint operations.
    def work(size: int) -> int:
        inspected = 0

        class Text(str):
            def __iter__(self) -> Iterator[str]:
                nonlocal inspected
                for character in super().__iter__():
                    inspected += 1
                    yield character

        assert _distance(Text("a" * size), Text("b" * size)) == size
        return inspected

    assert work(2048) <= work(512) * 8
