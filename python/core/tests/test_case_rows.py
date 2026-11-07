"""Parsed case rows use the same validation as the file readers."""

from pathlib import Path

import pytest

from trialkit.core import EvalCase, cases_from_rows


def test_cases_from_rows_validates_and_converts() -> None:
    rows = [
        {"id": "one", "input": {"text": "hello"}, "tags": ["test"], "metadata": {"n": 2}},
        {"id": "two", "input": None, "expected": False, "xfail": "known"},
    ]
    assert cases_from_rows(rows, path=Path("cases.yaml")) == [
        EvalCase(id="one", input={"text": "hello"}, tags=["test"], metadata={"n": 2}),
        EvalCase(id="two", input=None, expected=False, xfail="known"),
    ]


@pytest.mark.parametrize(
    ("rows", "reason"),
    [
        ({}, "cases must be an array"),
        ([], "the file has no cases"),
        ([{"id": "a"}], "dataset.cases[0].input is required"),
        ([{"id": "a", "input": 1, "extra": 2}], 'dataset.cases[0] has unknown field "extra"'),
        (
            [{"id": "a", "input": 1}, {"id": "a", "input": 2}],
            'dataset "cases.yaml" has two cases with id "a"',
        ),
        ([{"id": "a", "input": {"value": float("inf")}}], "Infinity is not valid JSON"),
    ],
)
def test_cases_from_rows_rejects_invalid_rows(rows: object, reason: str) -> None:
    with pytest.raises(TypeError) as caught:
        cases_from_rows(rows, path="cases.yaml")
    assert str(caught.value).startswith("cases.yaml:1: ")
    assert reason in str(caught.value)


def test_cases_from_rows_uses_supplied_row_lines() -> None:
    rows = [{"id": "a", "input": 1}, {"id": "a", "input": 2}]
    with pytest.raises(TypeError) as caught:
        cases_from_rows(rows, path="cases.yaml", lines=[3, 8])
    assert str(caught.value) == 'cases.yaml:8: dataset "cases.yaml" has two cases with id "a"'
    with pytest.raises(TypeError) as caught:
        cases_from_rows(rows, path="cases.yaml", lines=range(3, 5))
    assert str(caught.value) == 'cases.yaml:4: dataset "cases.yaml" has two cases with id "a"'


@pytest.mark.parametrize("lines", [[], [1, 2], [0], [-1], [True], ["1"], "1"])
def test_cases_from_rows_rejects_invalid_line_lists(lines: object) -> None:
    with pytest.raises(TypeError, match="lines must have one positive integer per row"):
        cases_from_rows(
            [{"id": "a", "input": 1}],
            path="cases.yaml",
            lines=lines,  # type: ignore[arg-type]
        )
