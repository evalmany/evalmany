"""Shared scorer verdicts, result validation and bounded, stack-safe comparisons."""

from __future__ import annotations

import asyncio
import re
import sys
import threading
from collections import defaultdict
from collections.abc import Callable, Iterator, Mapping
from typing import Any, Literal, Self

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    TrialContext,
    run_eval,
)
from evalmany.core._errors import is_misuse
from evalmany.core.internal import js_number
from evalmany.core.util import describe_value
from evalmany.scorers import (
    _tool_calls,
    bleu,
    edit_distance,
    exact,
    includes,
    json_similarity,
    list_match,
    loop_check,
    membership,
    numeric,
    regex,
    rouge,
    schema,
    set_match,
    tool_calls,
    tool_policy,
)
from evalmany.scorers._text import levenshtein
from evalmany.scorers.audio import (
    abrupt_cutoff,
    agent_responsiveness,
    audio_clipping,
    audio_dropout,
    audio_glitch,
    audio_integrity,
    audio_loop,
    dead_stream,
    held_tone,
    response_latency,
    voice_reliability,
)
from python.scorers.tests.support import context, read_fixture, score_case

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
        {"ignoreCase": "ignore_case"}.get(key, key): (
            "in_order" if key == "order" and value == "inOrder" else value
        )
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


@pytest.mark.parametrize("row", FIXTURE["lowercase"], ids=lambda row: row["why"])
def test_unicode_lowercase(row: dict[str, Any]) -> None:
    ignore_case = row["ignoreCase"]
    for judge in (
        exact(ignore_case=ignore_case),
        includes(ignore_case=ignore_case),
        edit_distance(ignore_case=ignore_case, threshold=1),
    ):
        score = score_case(judge, EvalCase("c", "", row["expected"]), row["output"])
        assert score.passed == row["pass"], judge.name


def test_transformed_edit_distance_boundary_on_either_side() -> None:
    row = FIXTURE["lowercaseLimit"]
    text, other, points = row["text"] * row["count"], row["other"], row["points"]
    judge = edit_distance(ignore_case=True)
    for output, reference in ((text, other), (other, text)):
        score = score_case(judge, EvalCase("c", "", reference), output)
        assert score.value == 1 - (points - 1) / points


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


def _schema_run(validate: Callable[[Any], Any]) -> Any:
    return asyncio.run(
        run_eval(
            EvalDefinition(
                name="schema-issue-reads",
                dataset=Dataset(cases=[EvalCase("c", "")]),
                task=lambda _: "raw",
                scorers=[schema(schema=validate)],
            )
        )
    )


@pytest.mark.parametrize("row", FIXTURE["schemaIssues"], ids=lambda row: row["why"])
def test_shared_schema_issue_shapes(row: dict[str, Any]) -> None:
    run = _schema_run(lambda _: {"issues": row["issues"]})
    case = run.cases[0]
    assert case.outcome == row["outcome"]
    trial = case.trials[0]
    if row["outcome"] == "error":
        assert row["reason"] in (case.reason or "")
        assert (trial.error_class, trial.scores) == ("misuse", ())
    else:
        [score] = trial.scores
        assert (score.value, score.passed) == (0, False)
        if "reason" in row:
            assert score.reason == row["reason"]


def test_schema_reads_class_message_path_and_key_once() -> None:
    reads: list[str] = []

    def once(key: str) -> None:
        assert key not in reads, f"{key} was read twice"
        reads.append(key)

    class Segment:
        @property
        def key(self) -> str:
            once("key")
            return ""

    class Issue:
        @property
        def message(self) -> str:
            once("message")
            return "bad"

        @property
        def path(self) -> list[Segment]:
            once("path")
            return [Segment()]

    run = _schema_run(lambda _: {"issues": [Issue()]})
    [score] = run.cases[0].trials[0].scores
    assert not score.passed
    assert score.reason == "expected output to match the schema; 1 issue: : bad"
    assert reads == ["message", "path", "key"]


def test_schema_keeps_returned_member_errors_separate_from_validator_errors() -> None:
    original = RuntimeError("member inaccessible")

    class Issue:
        @property
        def message(self) -> str:
            raise original

    def returning(_: Any) -> Any:
        return {"issues": [Issue()]}

    def throwing(_: Any) -> Any:
        raise original

    read = _schema_run(returning).cases[0].trials[0]
    assert (read.outcome, read.error_class, read.scores) == ("error", "misuse", ())
    with pytest.raises(TypeError) as caught:
        score_case(schema(schema=returning), EvalCase("c", "q"), 1)
    assert caught.value.__cause__ is original
    assert _schema_run(throwing).cases[0].outcome == "fail"

    class Offline:
        @property
        def message(self) -> str:
            raise InfrastructureError("member store is down")

    trial = _schema_run(lambda _: {"issues": [Offline()]}).cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", "infrastructure", ())


def test_schema_getter_attribute_error_means_absence() -> None:
    reads = 0

    class Result:
        value = 1

        @property
        def issues(self) -> None:
            nonlocal reads
            reads += 1
            raise AttributeError("no issues attribute")

    trial = _schema_run(lambda _: Result()).cases[0].trials[0]
    assert trial.outcome == "pass"
    assert reads == 1


def test_schema_treats_unset_optional_slots_as_absent() -> None:
    class Issue:
        __slots__ = ("message", "path")
        message: str
        path: list[str]

    class Result:
        __slots__ = ("issues", "value")
        issues: list[Issue]
        value: int

    result = Result()
    result.value = 1
    trial = _schema_run(lambda _: result).cases[0].trials[0]
    assert trial.outcome == "pass"

    issue = Issue()
    issue.message = "bad"
    result.issues = [issue]
    trial = _schema_run(lambda _: result).cases[0].trials[0]
    assert trial.outcome == "fail"
    assert trial.scores[0].reason == "expected output to match the schema; 1 issue: bad"


@pytest.mark.parametrize("member", ["slot", "property"])
def test_schema_reads_issues_from_getattr(member: str) -> None:
    calls: list[str] = []

    class Fallback:
        __slots__ = ()
        value = 1

        def __getattr__(self, name: str) -> list[dict[str, str]]:
            calls.append(name)
            if name == "issues":
                return [{"message": "bad"}]
            raise AttributeError(name)

    class Slot(Fallback):
        __slots__ = ("issues",)

    class Property(Fallback):
        @property
        def issues(self) -> None:
            raise AttributeError("use fallback")

    result = Slot() if member == "slot" else Property()
    trial = _schema_run(lambda _: result).cases[0].trials[0]
    assert trial.outcome == "fail"
    assert trial.scores[0].reason == "expected output to match the schema; 1 issue: bad"
    assert calls == ["issues"]


def test_schema_uses_mapping_keys_without_falling_back_to_attributes() -> None:
    class Result(dict[str, Any]):
        @property
        def issues(self) -> Any:
            pytest.fail("schema must not look up attributes on a mapping")

    result = Result(value=1)
    assert _schema_run(lambda _: result).cases[0].outcome == "pass"
    result["issues"] = [{"message": "bad"}]
    trial = _schema_run(lambda _: result).cases[0].trials[0]
    assert trial.outcome == "fail"
    assert trial.scores[0].reason == "expected output to match the schema; 1 issue: bad"


@pytest.mark.parametrize(
    ("result", "outcome", "value"),
    [
        ({}, "error", None),
        (defaultdict(lambda: None), "error", None),
        ({"value": "ok"}, "pass", 1),
        (defaultdict[str, Any](list, value="ok"), "pass", 1),
    ],
)
def test_schema_cannot_create_missing_dict_fields(
    result: dict[str, Any], outcome: str, value: int | None
) -> None:
    before = dict(result)
    trial = _schema_run(lambda _: result).cases[0].trials[0]
    assert (trial.outcome, trial.error_class) == (outcome, "misuse" if value is None else None)
    assert [score.value for score in trial.scores] == ([] if value is None else [value])
    assert result == before


@pytest.mark.parametrize(("status", "error_class"), [(503, "infrastructure"), (None, "misuse")])
def test_schema_does_not_hide_a_failed_mapping_lookup(status: int | None, error_class: str) -> None:
    class ReadFailed(KeyError):
        def __init__(self, status: int | None) -> None:
            super().__init__("cannot load issues")
            self.status = status

    error = ReadFailed(status)
    reads: list[str] = []

    def read(key: str) -> Any:
        reads.append(key)
        if key == "issues":
            raise error
        return True

    trial = _schema_run(lambda _: _LazyExactMap(["value"], read)).cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", error_class, ())
    assert reads == ["issues"]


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
    case = _schema_run(lambda _: result).cases[0]
    trial = case.trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", "misuse", ())
    assert "schema: validator returned invalid" in (case.reason or "")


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


class _LazyExactMap(Mapping[str, Any]):
    def __init__(self, keys: list[str], read: Callable[[str], Any]) -> None:
        self._keys = keys
        self._read = read

    def __iter__(self) -> Iterator[str]:
        return iter(self._keys)

    def __len__(self) -> int:
        return len(self._keys)

    def __getitem__(self, key: str) -> Any:
        return self._read(key)


def test_exact_reads_only_reached_members() -> None:
    reads = []

    def output(key: str) -> int:
        reads.append(key)
        assert key == "a", "output.b should not be read"
        return 1

    result = score_case(
        exact(expected={"b": object(), "a": 2}),
        EvalCase("c", ""),
        _LazyExactMap(["b", "a"], output),
    )
    assert (result.value, result.passed, result.reason) == (0, False, 'at ["a"]: expected 2, got 1')
    assert reads == ["a"]


@pytest.mark.parametrize("base", [dict, list, tuple, str, int, float])
def test_exact_rejects_python_reference_subclasses(base: type[Any]) -> None:
    derived = type("Derived", (base,), {})
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="builtin-references",
                dataset=Dataset(cases=[EvalCase("c", "")]),
                task=lambda _: base(),
                scorers=[exact(expected=derived())],
            )
        )
    )
    trial = run.cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", "misuse", ())


def test_exact_bounds_the_path_before_formatting_a_reason() -> None:
    key = 'a." ' * 400
    result = score_case(exact(), EvalCase("c", "", {key: 2}), {key: 1})
    assert result.reason == f"at {describe_value([key])}: expected 2, got 1"
    assert len(result.reason) < 240


@pytest.mark.parametrize("row", FIXTURE["exactAccess"], ids=lambda row: row["why"])
def test_exact_reference_access_precedes_output(row: dict[str, Any]) -> None:
    reads = 0

    def reject_output(_: Any) -> Any:
        nonlocal reads
        reads += 1
        raise RuntimeError("the output path was read too soon")

    def read(key: str) -> Any:
        nonlocal reads
        assert key == "a"
        if row["mode"] != "output":
            return reject_output(None)
        reads += 1
        return set()

    mode = row["mode"]
    options: dict[str, Any] = {}
    if mode != "missing":
        options["expected"] = {"root": set(), "child": {"a": set()}, "output": {"a": 1}}[mode]
    if mode in {"missing", "root"}:
        options["output"] = reject_output
    else:
        options["output"] = lambda _: _LazyExactMap(["a"], read)
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="exact-reference-access",
                dataset=Dataset(cases=[EvalCase("c", "")]),
                task=lambda _: "raw",
                scorers=[exact(**options)],
            )
        )
    )
    item = run.cases[0]
    assert item.outcome == row["outcome"]
    assert row["reason"] in (item.reason or "")
    assert item.trials[0].error_class == ("misuse" if row["outcome"] == "error" else None)
    if row["outcome"] == "error":
        assert item.trials[0].scores == ()
    else:
        [score] = item.trials[0].scores
        assert (score.value, score.passed) == (0, False)
    assert reads == row["reads"]


def test_reference_validation_misuse_keeps_the_original_exception() -> None:
    original = RuntimeError("cannot read the needles")

    class BrokenNeedles(list[str]):
        def __iter__(self) -> Iterator[str]:
            raise original

    with pytest.raises(TypeError) as caught:
        score_case(includes(expected=lambda _: BrokenNeedles(["a"])), EvalCase("c", "", "a"), "a")
    assert is_misuse(caught.value)
    assert caught.value.__cause__ is original
    assert not is_misuse(original)


def test_includes_checks_the_same_needles_it_uses() -> None:
    iterated = 0

    class ChangingNeedles(list[str]):
        def __iter__(self) -> Iterator[str]:
            nonlocal iterated
            iterated += 1
            return iter(["required"] if iterated == 1 else [""])

    scorer = includes(expected=ChangingNeedles(["required"]))
    assert not score_case(scorer, EvalCase("c", ""), "unrelated").passed
    assert iterated == 1
    with pytest.raises(TypeError, match="non-empty"):
        includes(expected=[""])


def test_tool_calls_checks_the_number_of_consumed_calls() -> None:
    class Underreported(list[dict[str, str]]):
        def __len__(self) -> int:
            return 1

    calls = Underreported([{"name": "lookup"}] * 257)
    judge = tool_calls(order="any", expected=[{"name": "lookup"}])
    with pytest.raises(ValueError, match="at most 256 calls"):
        score_case(judge, EvalCase("c", ""), calls)


@pytest.mark.parametrize("row", FIXTURE["toolCallLimits"], ids=lambda row: row["why"])
def test_tool_calls_refuse_one_call_more_than_the_limit(row: dict[str, Any]) -> None:
    # The shared fixture pins both limits and the messages.
    # A long ordered mismatch can compare every pair; any-order assignment can take more work.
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


def test_tool_calls_accepts_two_passing_lists_of_2000_calls() -> None:
    calls = [{"name": "tool", "args": {"index": index}} for index in range(2000)]
    result = score_case(tool_calls(), EvalCase("c", "q", calls), calls, context())
    assert (result.value, result.passed, result.reason) == (1, True, "matched 2000 of 2000 calls")


@pytest.mark.parametrize("size", [8, 32])
@pytest.mark.parametrize("order", ["exact", "in_order"])
def test_passing_tool_calls_compare_linearly(
    size: int, order: Literal["exact", "in_order"], monkeypatch: pytest.MonkeyPatch
) -> None:
    same = _tool_calls._same
    comparisons = 0

    def count(want: dict[str, Any], got: dict[str, Any], modes: tuple[str, str]) -> bool:
        nonlocal comparisons
        comparisons += 1
        return same(want, got, modes)

    monkeypatch.setattr(_tool_calls, "_same", count)
    wanted = [{"name": str(index)} for index in range(size)]
    actual = (
        wanted
        if order == "exact"
        else [call for item in wanted for call in ({"name": "extra"}, item)]
    )
    result = score_case(tool_calls(order=order), EvalCase("c", "q", wanted), actual, context())
    assert (result.value, result.passed) == (1, True)
    assert result.reason == f"matched {size} of {size} calls"
    assert comparisons == len(actual)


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
            assert levenshtein(left, right) == reference(left, right)
    assert levenshtein("a" * 10000, "b" * 10000) == 10000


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

        assert levenshtein(Text("a" * size), Text("b" * size)) == size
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


def test_schema_reads_synchronous_result_fields_without_blocking_another_trial() -> None:
    async def exercise() -> None:
        loop = asyncio.get_running_loop()
        loop_thread = threading.get_ident()
        entered = asyncio.Event()
        release = threading.Event()
        threads: list[int] = []

        class Result:
            @property
            def issues(self) -> None:
                thread = threading.get_ident()
                threads.append(thread)
                loop.call_soon_threadsafe(entered.set)
                if thread != loop_thread:
                    release.wait()

        async def task(value: str) -> str:
            if value == "second":
                await entered.wait()
                release.set()
            return value

        try:
            result = await run_eval(
                EvalDefinition(
                    name="schema-result-workers",
                    dataset=Dataset(
                        cases=[EvalCase("first", "first"), EvalCase("second", "second")]
                    ),
                    task=task,
                    scorers=[schema(schema=lambda _: Result())],
                ),
                concurrency=2,
            )
        finally:
            release.set()
        assert [case.outcome for case in result.cases] == ["pass", "pass"]
        assert len(threads) == 2
        assert all(thread != loop_thread for thread in threads)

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

    context: TrialContext

    async def task(_: str, ctx: TrialContext) -> str:
        nonlocal context
        context = ctx
        return "reference"

    def select(_: Any) -> Any:
        if row["kind"] == "skip":
            context.skip(row["reason"])
        raise error

    judge = exact(expected=select) if row["picker"] == "expected" else exact(output=select)

    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="picker-errors",
                dataset=Dataset(cases=[EvalCase("c", "", "reference")]),
                task=task,
                scorers=[judge],
            )
        )
    )
    case = run.cases[0]
    assert case.outcome == row["outcome"]
    if "reason" in row:
        assert case.reason == row["reason"]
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


NAMED: list[tuple[str, Callable[..., Any]]] = [
    ("exact", exact),
    ("includes", includes),
    ("regex", lambda **kw: regex(pattern=re.compile("x"), **kw)),
    ("numeric", numeric),
    ("set_match", set_match),
    ("edit_distance", edit_distance),
    ("schema", lambda **kw: schema(schema=int, **kw)),
    ("tool_calls", tool_calls),
    ("tool_policy", lambda **kw: tool_policy(max_calls=1, **kw)),
    ("loop_check", lambda **kw: loop_check(max_stagnant=1, **kw)),
    ("list_match", list_match),
    ("json_similarity", json_similarity),
    ("rouge", rouge),
    ("bleu", bleu),
    ("membership", membership),
    ("audio_clipping", audio_clipping),
    ("response_latency", response_latency),
    ("dead_stream", dead_stream),
    ("audio_dropout", audio_dropout),
    ("held_tone", held_tone),
    ("abrupt_cutoff", abrupt_cutoff),
    ("audio_loop", audio_loop),
    ("audio_glitch", audio_glitch),
    ("audio_integrity", audio_integrity),
    ("agent_responsiveness", agent_responsiveness),
    ("voice_reliability", voice_reliability),
]


@pytest.mark.parametrize("name", ["", " \u00a0\t", None, 5], ids=repr)
@pytest.mark.parametrize(("who", "create"), NAMED, ids=[who for who, _ in NAMED])
def test_bad_scorer_name_is_refused_at_creation(
    who: str, create: Callable[..., Any], name: object
) -> None:
    with pytest.raises(TypeError) as raised:
        create(name=name)
    assert str(raised.value) == f"{who}: name must be a nonblank string, got {describe_value(name)}"
