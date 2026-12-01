"""Shared scorer verdicts, result validation and bounded, stack-safe comparisons."""

from __future__ import annotations

import asyncio
import sys
import threading
from collections.abc import Callable, Iterator
from typing import Any, Literal, Self

import pytest

from python.scorers.tests.support import context, read_fixture, score_case
from trialkit.core import Dataset, EvalCase, EvalDefinition, InfrastructureError, Scorer, run_eval
from trialkit.core._errors import is_misuse
from trialkit.core.internal import js_number
from trialkit.scorers import (
    bleu,
    edit_distance,
    exact,
    includes,
    membership,
    numeric,
    rouge,
    schema,
    set_match,
    tool_calls,
)
from trialkit.scorers._text import _distance

FIXTURE = read_fixture("scorers.json")
FACTORIES: dict[str, Callable[..., Scorer[Any, Any, Any]]] = {
    "exact": exact,
    "numeric": numeric,
    "setMatch": set_match,
    "editDistance": edit_distance,
    "includes": includes,
    "rouge": rouge,
    "bleu": bleu,
    "membership": membership,
    "toolCalls": tool_calls,
}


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
            score_case(scorer, case, row["output"], context())
        assert is_misuse(caught.value)
        assert str(caught.value) == row["error"]
    else:
        result = score_case(scorer, case, row["output"], context())
        assert {"value": result.value, "pass": result.passed, "reason": result.reason} == {
            key: row[key] for key in ("value", "pass", "reason")
        }


@pytest.mark.parametrize("row", FIXTURE["referenceChecks"], ids=lambda row: row["scorer"])
def test_shared_scorer_reference_before_invalid_output(row: dict[str, Any]) -> None:
    selections = 0

    def select(output: Any) -> Any:
        nonlocal selections
        selections += 1
        return output

    scorer = FACTORIES[row["scorer"]](output=select)
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="reference-first",
                dataset=Dataset(
                    cases=[
                        EvalCase[Any, Any]("bare", "q"),
                        EvalCase("null", "q", None),
                        EvalCase("present", "q", row["expected"]),
                    ]
                ),
                task=lambda _: row["output"],
                scorers=[scorer],
            )
        )
    )
    assert [item.outcome for item in result.cases] == ["error", "error", "fail"]
    for item in result.cases[:2]:
        assert f"{scorer.name}: case {item.case_id} has no expected value" in (item.reason or "")
        assert (item.failures, item.errors) == (0, 1)
    assert (result.cases[2].failures, result.cases[2].errors) == (1, 0)
    assert selections == 1


@pytest.mark.parametrize("row", FIXTURE["referenceLengths"], ids=lambda row: row["why"])
def test_edit_reference_length_precedes_output(row: dict[str, Any]) -> None:
    selections = 0
    expected = row["text"] * row["count"]
    options = {"ignore_case": row["options"].get("ignoreCase", False)}

    def output(_: Any) -> str:
        nonlocal selections
        selections += 1
        return "ok"

    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="reference-length",
                dataset=Dataset(cases=[EvalCase("c", "", expected)]),
                task=lambda _: "ok",
                scorers=[edit_distance(output=output, **options)],
            )
        )
    )
    case = run.cases[0]
    assert (case.outcome, case.errors, case.failures) == ("error", 1, 0)
    assert "10000 code points" in (case.reason or "")
    assert selections == 0
    with pytest.raises(ValueError, match="10000 code points"):
        edit_distance(expected=expected, **options)


@pytest.mark.parametrize("row", FIXTURE["fixedExpected"], ids=lambda row: row["scorer"])
def test_shared_scorer_fixed_expected_without_case_reference(row: dict[str, Any]) -> None:
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="fixed-expected",
                dataset=Dataset(
                    cases=[
                        EvalCase[Any, Any]("bare", "q"),
                        EvalCase("null", "q", None),
                        EvalCase("ignored", "q", {"ignored": True}),
                    ]
                ),
                task=lambda _: row["output"],
                scorers=[FACTORIES[row["scorer"]](expected=row["expected"])],
            )
        )
    )
    assert [item.outcome for item in result.cases] == ["pass", "pass", "pass"]


@pytest.mark.parametrize(("name", "version"), FIXTURE["versions"].items())
def test_shared_scorer_version(name: str, version: str) -> None:
    assert FACTORIES[name]().version == version


@pytest.mark.parametrize("row", FIXTURE["reasonChecks"], ids=lambda row: row["scorer"])
def test_shared_scorer_reason_reports_raw_failing_score(row: dict[str, Any]) -> None:
    output: Any
    expected: Any
    if row["kind"] == "set":
        output = list(range(row["matching"] + row["extra"]))
        expected = [
            *range(row["matching"]),
            *(-index - 1 for index in range(row["missing"])),
        ]
    else:
        separator = " " if row["kind"] == "tokens" else ""
        output = f"a{separator}" * row["matching"] + f"b{separator}" * row["extra"]
        expected = f"a{separator}" * row["matching"] + f"c{separator}" * row["missing"]
    scorer = FACTORIES[row["scorer"]](**row["options"])
    result = score_case(scorer, EvalCase("c", "q", expected), output, context())
    assert result.passed is False
    assert result.value < row["options"]["threshold"]
    assert "0.800" not in (result.reason or "")
    assert js_number(result.value) in (result.reason or "")
    passing = score_case(
        FACTORIES[row["scorer"]](**{**row["options"], "threshold": result.value}),
        EvalCase("c", "q", expected),
        output,
        context(),
    )
    assert passing.passed is True
    assert passing.value == result.value
    assert f"{row['label']} 0.800" in (passing.reason or "")


@pytest.mark.parametrize("name", list(FACTORIES))
@pytest.mark.parametrize("row", FIXTURE["emptyExpectedPickers"], ids=lambda row: row["why"])
def test_shared_scorer_empty_expected_picker(name: str, row: dict[str, Any]) -> None:
    scorer = FACTORIES[name](expected=lambda _: row.get("value"))
    case: EvalCase[Any, Any] = EvalCase("c", "q", {"reference": "kept"})
    with pytest.raises(TypeError) as caught:
        score_case(scorer, case, "kept", context())
    assert is_misuse(caught.value)
    assert str(caught.value) == f"{scorer.name}: expected picker returned no value for case c"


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
        score_case(scorer, EvalCase("c", "q"), 1, context())
    assert is_misuse(caught.value)
    assert "schema: validator returned" in str(caught.value)


@pytest.mark.parametrize("result", [{"value": 1}, {"issues": None}])
def test_schema_accepts_a_callable_and_optional_issues(result: dict[str, Any]) -> None:
    scorer = schema(schema=lambda _: result)
    assert score_case(scorer, EvalCase("c", "q"), 1, context()).passed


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
    result = score_case(schema(schema=lambda _: failure), EvalCase("c", "q"), {}, context())
    assert (result.value, result.passed, result.reason) == (
        0,
        False,
        "expected output to match the schema; 3 issues: name: must be a string; "
        "items.0: must be a number; must be an object",
    )


def test_schema_lists_at_most_five_issues_of_a_class_based_failure() -> None:
    failure = ArkLikeFailure([ArkLikeError(f"bad {index}", index) for index in range(7)])
    result = score_case(schema(schema=lambda _: failure), EvalCase("c", "q"), {}, context())
    reason = result.reason or ""
    assert "7 issues: 0: bad 0; 1: bad 1" in reason
    assert "4: bad 4; and 2 more" in reason
    assert "bad 5" not in reason


def test_schema_passes_a_class_based_success_that_has_a_value() -> None:
    class Success:
        @property
        def value(self) -> int:
            return 42

    assert score_case(schema(schema=lambda _: Success()), EvalCase("c", "q"), {}, context()).passed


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
        assert score_case(scorer, case, left, ctx).passed
    finally:
        sys.setrecursionlimit(previous)


def test_exact_accepts_500_levels_and_refuses_one_more_without_recursing() -> None:
    def nested(levels: int, leaf: Any = None) -> Any:
        value = leaf
        for _ in range(levels):
            value = [value]
        return value

    ctx = context()
    assert score_case(exact(), EvalCase("c", "q", nested(500)), nested(500), ctx).passed
    assert not score_case(exact(), EvalCase("c", "q", nested(500, 1)), nested(500), ctx).passed
    with pytest.raises(ValueError, match="at most 500 levels"):
        score_case(exact(), EvalCase("c", "q", nested(501)), nested(501), ctx)


def test_exact_reports_the_first_member_that_is_not_json() -> None:
    # The first problem in the order of the text decides; TypeScript reports the same member.
    with pytest.raises(TypeError, match=r"got set$"):
        score_case(
            exact(), EvalCase("c", "q", {"a": 1, "b": 1}), {"a": set(), "b": b"x"}, context()
        )
    with pytest.raises(TypeError, match=r"got bytes$"):
        score_case(exact(), EvalCase("c", "q", [1, 1]), [b"x", set()], context())
    # The difference at the first position ends the comparison before the second one is read.
    pairs = [([1, set()], [2, set()]), ({"a": 1, "b": set()}, {"a": 2, "b": set()})]
    for output, expected in pairs:
        assert not score_case(exact(), EvalCase("c", "q", expected), output, context()).passed


@pytest.mark.parametrize("row", FIXTURE["toolCallLimits"], ids=lambda row: row["why"])
def test_tool_calls_refuse_one_call_more_than_the_limit(row: dict[str, Any]) -> None:
    # `exact` and `in_order` compare each pair of calls once. With `any`, the scorer searches for
    # the best assignment of the calls of the output to the expected calls, and the work grows with
    # the cube of the lists. The shared fixture pins both limits and the messages.
    options: dict[str, Any] = {
        {"argsMatch": "args_match", "resultsMatch": "results_match"}.get(key, key): (
            "in_order" if value == "inOrder" else value
        )
        for key, value in row["options"].items()
    }
    call = {"name": "tool", "args": {}, "result": {}}
    over = [call] * (row["limit"] + 1)
    expected_message = row["message"].replace("output", "expected")
    with pytest.raises(ValueError, match="at most") as created:
        tool_calls(**options, expected=over)
    assert str(created.value) == expected_message
    scorer = tool_calls(**options)
    with pytest.raises(ValueError, match="at most") as refused_output:
        score_case(scorer, EvalCase("c", "q", [call]), over, context())
    assert str(refused_output.value) == row["message"]
    with pytest.raises((TypeError, ValueError), match="at most") as refused_expected:
        score_case(scorer, EvalCase("c", "q", over), [call], context())
    assert str(refused_expected.value) == expected_message
    # The limit itself is accepted. One expected call keeps the work of the cheap orders small.
    assert score_case(scorer, EvalCase("c", "q", [call]), over[1:], context()).value > 0


@pytest.mark.parametrize(
    ("order", "args"),
    [("exact", "equal"), ("in_order", "equal"), ("exact", "subset"), ("in_order", "subset")],
)
def test_tool_calls_scores_300_calls_with_the_cheap_orders(
    order: Literal["exact", "in_order"], args: Literal["equal", "subset"]
) -> None:
    calls = [{"name": "tool", "args": {"index": index}} for index in range(300)]
    scorer = tool_calls(order=order, args_match=args)
    result = score_case(scorer, EvalCase("c", "q", calls), calls, context())
    assert (result.value, result.passed, result.reason) == (1, True, "matched 300 of 300 calls")


def test_tool_calls_compares_two_lists_of_2000_calls_once() -> None:
    # Every pair of calls is compared: 4 million pairs, about 2 s. The test has no time bound.
    calls = [{"name": "tool", "args": {"index": index}} for index in range(2000)]
    result = score_case(tool_calls(), EvalCase("c", "q", calls), calls, context())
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
    result = score_case(cheap, case, None, ctx)
    assert (result.value, result.passed, result.reason) == (1, True, "matched 300 of 300 calls")
    search = tool_calls(order="any", expected=[{"name": "lookup"}])
    with pytest.raises(ValueError, match="at most 256 calls"):
        score_case(search, case, None, ctx)


def test_tool_assignment_does_not_use_the_python_stack() -> None:
    calls = [{"name": "tool", "args": {}}] * 160
    scorer = tool_calls(order="any", args_match="subset", expected=calls)
    case: EvalCase[Any, Any] = EvalCase("c", "q")
    ctx = context()
    previous = sys.getrecursionlimit()
    try:
        sys.setrecursionlimit(150)
        assert score_case(scorer, case, calls, ctx).passed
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


@pytest.mark.parametrize("async_validator", [False, True])
def test_schema_picker_runs_off_loop_without_blocking_other_trials(
    *, async_validator: bool
) -> None:
    async def exercise() -> None:
        loop = asyncio.get_running_loop()
        loop_thread = threading.get_ident()
        entered = asyncio.Event()
        release = threading.Event()
        picker_threads: dict[str, int] = {}
        validator_threads: dict[str, int] = {}

        def output(value: str) -> str:
            picker_threads[value] = threading.get_ident()
            if value == "first":
                loop.call_soon_threadsafe(entered.set)
                if threading.get_ident() != loop_thread:
                    release.wait()
            return value

        def plain(value: str) -> dict[str, str]:
            validator_threads[value] = threading.get_ident()
            return {"value": value}

        async def asynchronous(value: str) -> dict[str, str]:
            return plain(value)

        async def task(value: str) -> str:
            if value == "second":
                await entered.wait()
                release.set()
            return value

        try:
            result = await run_eval(
                EvalDefinition(
                    name="schema-workers",
                    dataset=Dataset(
                        cases=[EvalCase("first", "first"), EvalCase("second", "second")]
                    ),
                    task=task,
                    scorers=[
                        schema(schema=asynchronous if async_validator else plain, output=output)
                    ],
                ),
                concurrency=2,
            )
        finally:
            release.set()
        assert [case.outcome for case in result.cases] == ["pass", "pass"]
        assert all(thread != loop_thread for thread in picker_threads.values())
        if async_validator:
            assert all(thread == loop_thread for thread in validator_threads.values())
        else:
            assert picker_threads == validator_threads

    asyncio.run(exercise())


@pytest.mark.parametrize(
    "row", [row for row in FIXTURE["exactAtoms"] if "tsAtom" not in row], ids=lambda row: row["why"]
)
def test_exact_json_atoms(row: dict[str, Any]) -> None:
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="exact-atoms",
                dataset=Dataset(cases=[EvalCase("c", "")]),
                task=lambda _: row["output"],
                scorers=[exact(expected=row["expected"])],
            )
        )
    )
    case = run.cases[0]
    assert case.outcome == row["outcome"]
    if row["outcome"] == "error":
        assert row["error"] in (case.reason or "")
        assert case.trials[0].error_class == "misuse"
        assert case.trials[0].scores == ()
    elif row["outcome"] == "pass":
        [score] = case.trials[0].scores
        assert score.passed
        assert score.value == 1


@pytest.mark.parametrize("row", FIXTURE["pickerErrors"])
def test_picker_error_classification(row: dict[str, Any]) -> None:
    if row["kind"] == "abort":
        error: BaseException = asyncio.CancelledError("selection aborted")

        def cancel(_: Any) -> Any:
            raise error

        with pytest.raises(asyncio.CancelledError):
            score_case(exact(expected=cancel), EvalCase("c", "", "reference"), "reference")
        return
    error = (
        InfrastructureError("reference service failed")
        if row["kind"] == "infrastructure"
        else KeyError("selection failed")
    )

    def select(_: Any) -> Any:
        raise error

    judge = exact(expected=select) if row["picker"] == "expected" else exact(output=select)

    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="picker-errors",
                dataset=Dataset(cases=[EvalCase("c", "", "reference")]),
                task=lambda _: "reference",
                scorers=[judge],
            )
        )
    )
    case = run.cases[0]
    assert case.outcome == row["outcome"]
    if row["picker"] == "expected" and row["kind"] == "ordinary":
        assert "exact: expected picker failed for case c" in (case.reason or "")
        assert case.trials[0].scores == ()


def test_tool_calls_do_not_read_ignored_args() -> None:
    class LazyArgs(dict[str, Any]):
        def get(self, key: Any, default: Any = None) -> Any:
            if key == "args":
                raise AssertionError("ignored args was read")
            return super().get(key, default)

    call = LazyArgs(name="lookup")
    for order in ("exact", "in_order", "any"):
        judge = tool_calls(expected=[call], args_match="ignore", order=order)
        result = score_case(judge, EvalCase("c", ""), [call])
        assert result.passed
        assert result.value == 1
    with pytest.raises(AssertionError, match="ignored args was read"):
        tool_calls(expected=[call], args_match="equal")
