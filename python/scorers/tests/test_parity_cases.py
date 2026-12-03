"""Cases ported from the TypeScript scorer tests."""

from __future__ import annotations

import math
from typing import Any, Literal

import pytest

from python.scorers.tests.support import read_fixture, score
from trialkit.scorers import edit_distance, exact, includes, numeric, set_match, tool_calls


@pytest.mark.parametrize(
    ("output", "expected", "passed"),
    [
        ([1, 2], [2, 1], False),
        ({"a": 1, "b": 2}, {"b": 2, "a": 1}, True),
        (True, 1, False),
        ({}, [], False),
        ([1, 2], [1, 2], True),
        ({"a": [" Ada "]}, {"a": ["ada"]}, True),
    ],
)
def test_exact_values(output: Any, expected: Any, *, passed: bool) -> None:
    assert score(exact(ignore_case=True, trim=True), output, expected).passed is passed


@pytest.mark.parametrize(
    "case",
    read_fixture("scorer-strings.json"),
    ids=lambda case: case["why"],
)
def test_exact_shared_trim_boundaries(case: dict[str, Any]) -> None:
    assert score(exact(trim=True), case["output"], case["expected"]).passed is case["pass"]


@pytest.mark.parametrize(
    ("mode", "output", "value", "passed"),
    [
        ("all", "red blue", 0.5, False),
        ("all", "red blue green gold", 1, True),
        ("any", "red", 1, True),
        ("any", "none", 0, False),
    ],
)
def test_includes_modes(
    mode: Literal["all", "any"], output: str, value: float, *, passed: bool
) -> None:
    result = score(includes(mode=mode), output, ["red", "blue", "green", "gold"])
    assert result.value == value
    assert result.passed is passed


@pytest.mark.parametrize(
    ("actual", "expected", "distance"),
    [
        ("abc", "abcd", 1),
        ("abc", "bcd", 2),
        ("flaw", "lawn", 2),
        ("sunday", "saturday", 3),
        ("intention", "execution", 5),
        ("", "abc", 3),
    ],
)
def test_levenshtein_pairs(actual: str, expected: str, distance: int) -> None:
    result = score(edit_distance(threshold=0), actual, expected)
    assert result.value == pytest.approx(1 - distance / max(len(actual), len(expected)))


def test_metric_duplicates_and_generator_expected_are_stable() -> None:
    scorer = set_match(expected=iter([1, "x", 1]))
    assert score(scorer, ["x", 1], None).passed
    assert score(scorer, [1, "x"], None).passed
    assert score(set_match(), [1], ["1"]).value == 0


@pytest.mark.parametrize("value", [None, True, math.inf, math.nan, {}, ["nested"]])
def test_invalid_set_items_are_rejected(value: Any) -> None:
    with pytest.raises(TypeError):
        score(set_match(), ["a", value], ["a"])


def test_numeric_bounds_and_partial_credit() -> None:
    assert score(numeric(tolerance=0.5), 10.5, 10).passed
    assert not score(numeric(tolerance=0.5), 10.6, 10).passed
    assert score(numeric(scale=10), 30, 10).value == 0
    with pytest.raises(TypeError):
        score(numeric(), math.nan, 1)


@pytest.mark.parametrize("row", read_fixture("numeric-relative.json"), ids=lambda row: row["why"])
def test_numeric_relative(row: dict[str, Any]) -> None:
    factory = numeric(
        tolerance=row.get("tolerance", 0),
        relative_tolerance=row.get("relativeTolerance", 0),
        scale=row.get("scale"),
    )
    result = score(factory, row["output"], row["expected"])
    assert result.value == pytest.approx(row["value"], abs=1e-15)
    assert result.passed is row["pass"]
    assert factory.version == "4"
    if row.get("relativeTolerance"):
        assert result.reason is not None
        assert "relative tolerance" in result.reason


@pytest.mark.parametrize("value", [-1, True, "0.2", math.nan, math.inf])
def test_invalid_relative_tolerance(value: Any) -> None:
    with pytest.raises(ValueError, match=r"relative_tolerance.*got "):
        numeric(relative_tolerance=value)


def test_explicit_match_mode_names() -> None:
    actual = [{"name": "find", "args": {"id": 1, "extra": True}, "result": 2}]
    expected = [{"name": "find", "args": {"id": 1}, "result": 2}]
    assert score(tool_calls(args_match="subset", results_match="equal"), actual, expected).passed
    for key, value in (("args", "subset"), ("results", "equal")):
        options: dict[str, Any] = {key: value}
        with pytest.raises(TypeError, match=key):
            tool_calls(**options)


@pytest.mark.parametrize("order", ["exact", "in_order", "any"])
@pytest.mark.parametrize("args", ["equal", "subset", "ignore"])
def test_tool_argument_modes_across_orders(
    order: Literal["exact", "in_order", "any"], args: Literal["equal", "subset", "ignore"]
) -> None:
    wanted = [{"name": "find", "args": {"filter": {"status": "paid"}}}]
    actual = [{"name": "find", "args": {"filter": {"status": "paid", "since": "2024"}}}]
    result = score(tool_calls(order=order, args_match=args), actual, wanted)
    assert result.passed is (args != "equal")


def test_tool_calls_preserve_duplicates_and_maximum_pairing() -> None:
    loose = {"name": "find", "args": {"status": "paid"}}
    strict = {"name": "find", "args": {"status": "paid", "customer": "c"}}
    scorer = tool_calls(order="any", args_match="subset")
    assert score(scorer, [strict, loose], [loose, strict]).passed
    assert not score(scorer, [strict], [loose, strict]).passed
    assert score(tool_calls(), [], []).passed


def test_tool_call_arguments_must_be_json_unless_ignored() -> None:
    with pytest.raises(TypeError):
        score(tool_calls(), [{"name": "x", "args": None}], [{"name": "x"}])
    assert score(
        tool_calls(args_match="ignore"), [{"name": "x", "args": None}], [{"name": "x"}]
    ).passed
