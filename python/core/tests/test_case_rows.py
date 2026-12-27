"""`cases_from_rows` runs `spec/fixtures/case-rows.json`, which the TypeScript tests run as well."""

from __future__ import annotations

import copy
from collections import UserDict
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import Dataset, EvalCase, cases_from_rows, dataset_hash
from python.core.tests.support import read_spec, revive

CALLS: list[dict[str, Any]] = read_spec("fixtures/case-rows.json")["calls"]


def test_the_fixture_has_calls_that_return_cases_and_calls_that_raise() -> None:
    # A fixture that lost its calls must not pass.
    assert len([call for call in CALLS if "cases" in call]) >= 2
    assert len([call for call in CALLS if "error" in call]) >= 25


@pytest.mark.parametrize("call", CALLS, ids=lambda call: call["why"])
def test_cases_from_rows_gives_the_result_of_the_fixture(call: dict[str, Any]) -> None:
    rows = revive(call["rows"])
    options = revive(call["options"])
    if "error" in call:
        with pytest.raises(TypeError) as caught:
            cases_from_rows(rows, **options)
        expected = call["error"].replace("{fn}", "cases_from_rows")
        expected = expected.replace("an array of strings", "a list or tuple of strings")
        assert str(caught.value) == expected
    else:
        assert cases_from_rows(rows, **options) == [EvalCase(**case) for case in call["cases"]]


def test_lines_can_be_any_sequence_of_integers() -> None:
    rows = [{"id": "a", "input": 1}, {"id": "a", "input": 2}]
    with pytest.raises(TypeError) as caught:
        cases_from_rows(rows, source="cases.yaml", lines=range(3, 5))
    assert str(caught.value) == 'cases.yaml:4: dataset "cases.yaml" has two cases with id "a"'


def test_source_must_be_a_string_not_a_path() -> None:
    source: Any = Path("cases.yaml")
    with pytest.raises(TypeError) as caught:
        cases_from_rows([{"id": "a", "input": 1}], source=source)
    assert str(caught.value).startswith("cases_from_rows: source must be a non-empty string, got ")


def test_cases_from_rows_does_not_change_the_rows_that_it_is_given() -> None:
    rows: list[dict[str, Any]] = [
        {
            "id": "a",
            "input": {"n": 1},
            "expected": None,
            "tags": None,
            "metadata": None,
            "skip": None,
            "xfail": None,
        },
        {"id": "b", "input": None, "expected": False, "tags": ["x"], "metadata": {"k": "v"}},
    ]
    before = copy.deepcopy(rows)
    cases = cases_from_rows(rows, source="tickets table")
    assert rows == before
    assert cases == [
        EvalCase(id="a", input={"n": 1}),
        EvalCase(id="b", input=None, expected=False, tags=["x"], metadata={"k": "v"}),
    ]


def test_cases_from_rows_does_not_change_an_earlier_row_when_a_later_row_is_refused() -> None:
    rows: list[dict[str, Any]] = [{"id": "a", "input": 1, "expected": None}, {"id": "b"}]
    before = copy.deepcopy(rows)
    with pytest.raises(TypeError) as caught:
        cases_from_rows(rows, source="tickets table")
    assert str(caught.value) == "tickets table: row 2: dataset.cases[1].input is required"
    assert rows == before


@pytest.mark.parametrize(
    ("lines", "place"),
    [(None, "tickets table: row 3"), ([10, 20, 30], "tickets table:30")],
    ids=["row number", "line number"],
)
def test_cases_from_rows_names_the_index_of_a_row_whose_value_is_not_json(
    lines: list[int] | None, place: str
) -> None:
    rows: list[dict[str, Any]] = [
        {"id": "a", "input": "x"},
        {"id": "b", "input": "y"},
        {"id": "c", "input": float("inf")},
    ]
    with pytest.raises(TypeError) as caught:
        cases_from_rows(rows, source="tickets table", lines=lines)
    assert str(caught.value) == (
        f"{place}: dataset.cases[2].input must be a JSON value: Infinity is not valid JSON"
    )


def test_cases_from_rows_refuses_nested_metadata_without_inspecting_its_contents() -> None:
    class Nested(dict[str, str]):
        def __iter__(self) -> Iterator[str]:
            pytest.fail("invalid metadata members must not be traversed")

    with pytest.raises(TypeError) as caught:
        cases_from_rows(
            [{"id": "a", "input": None, "metadata": {"k": Nested(secret="value")}}],
            source="tickets",
        )
    assert str(caught.value) == (
        "tickets: row 1: dataset.cases[0].metadata must map strings to "
        "strings, finite numbers or booleans"
    )


def test_cases_from_rows_rejects_an_unknown_key_without_loading_it() -> None:
    class Row(UserDict[str, object]):
        def __getitem__(self, key: str) -> object:
            if key == "extra":
                pytest.fail("unknown fields must not be read")
            return super().__getitem__(key)

    with pytest.raises(TypeError) as caught:
        cases_from_rows([Row(id="a", input=None, extra=True)], source="tickets")
    assert str(caught.value) == 'tickets: row 1: dataset.cases[0] has unknown field "extra"'


def test_cases_from_rows_names_only_the_type_of_a_non_string_key() -> None:
    class Row(UserDict[str | int, object]):
        def __getitem__(self, key: str | int) -> object:
            pytest.fail("no field can be read before the keys pass validation")

    row = Row({"extra": "private", "id": None, 123: "hidden"})
    with pytest.raises(TypeError) as caught:
        cases_from_rows([row], source="tickets")
    assert str(caught.value) == "tickets: row 1: dataset.cases[0] key must be a string, not an int"


@pytest.mark.parametrize(
    ("field", "bad", "later", "reason"),
    [
        ("id", "\ud83d", "input", "a string has a lone surrogate"),
        ("input", {1}, "expected", "a set is not a JSON value"),
    ],
)
def test_cases_from_rows_checks_json_before_looking_up_the_next_field(
    field: str, bad: object, later: str, reason: str
) -> None:
    class Row(dict[str, object]):
        def __getitem__(self, key: str) -> object:
            if key == later:
                pytest.fail(f"{later} must not be read after an invalid {field}")
            return super().__getitem__(key)

    row = Row(id="a", input=None, expected=None)
    row[field] = bad
    with pytest.raises(TypeError) as caught:
        cases_from_rows([row], source="tickets")
    assert str(caught.value) == (
        f"tickets: row 1: dataset.cases[0].{field} must be a JSON value: {reason}"
    )


@pytest.mark.parametrize("field", ["input", "expected"])
@pytest.mark.parametrize("access", ["index", "iteration"])
def test_case_rows_validate_the_indexed_json_that_hashing_uses(field: str, access: str) -> None:
    class ByIndex(list[object]):
        def __getitem__(self, index: Any) -> Any:
            return {1}

    class ByIteration(list[object]):
        def __iter__(self) -> Iterator[object]:
            return iter([0])

    class Row(dict[str, object]):
        def __getitem__(self, key: str) -> object:
            if key == "expected" and field == "input":
                pytest.fail("expected must not be read after the indexed input fails")
            return super().__getitem__(key)

    invalid = ByIndex([0]) if access == "index" else ByIteration([{1}])
    row = Row(id="a", input=0, expected=0)
    row[field] = {"nested": invalid}
    with pytest.raises(TypeError) as caught:
        cases_from_rows([row], source="tickets", lines=[12])
    assert str(caught.value) == (
        f"tickets:12: dataset.cases[0].{field} must be a JSON value: a set is not a JSON value"
    )


def test_case_rows_do_not_iterate_a_tuple_subclass_to_validate_json() -> None:
    class ByIteration(tuple[object, ...]):
        def __iter__(self) -> Iterator[object]:
            return iter([{1}])

    value = ByIteration((1, 2))
    cases = cases_from_rows([{"id": "a", "input": value}], source="tickets")
    assert cases[0].input is value
    assert dataset_hash(Dataset(cases=cases)) == dataset_hash(
        Dataset(cases=[EvalCase(id="a", input=[1, 2])])
    )


@pytest.mark.parametrize(
    ("field", "bad", "reason"),
    [
        ("id", None, "id must be a non-empty string, got null"),
        ("tags", False, "tags must be a list or tuple of strings, got false"),
        ("skip", False, "skip must be a non-empty string, got false"),
        ("xfail", False, "xfail must be a non-empty string, got false"),
    ],
)
def test_cases_from_rows_stops_at_the_first_invalid_field(
    field: str, bad: object, reason: str
) -> None:
    class Row(UserDict[str, object]):
        def __getitem__(self, key: str) -> object:
            if key in {"metadata", "input"}:
                pytest.fail(f"later field {key} must not be read")
            return super().__getitem__(key)

    row = Row(id="a", tags=["tag"], skip="s", xfail="x", metadata={}, input=None)
    row[field] = bad
    with pytest.raises(TypeError) as caught:
        cases_from_rows([row], source="tickets")
    assert str(caught.value) == f"tickets: row 1: dataset.cases[0].{reason}"


def test_cases_from_rows_validates_metadata_keys_before_reading_values() -> None:
    class Metadata(UserDict[str | int, object]):
        def __getitem__(self, key: str | int) -> object:
            pytest.fail("metadata values must not be read with an invalid key")

    metadata = Metadata({"ok": "value", 1: 2})
    with pytest.raises(TypeError) as caught:
        cases_from_rows([{"id": "a", "input": None, "metadata": metadata}], source="tickets")
    assert str(caught.value) == (
        "tickets: row 1: dataset.cases[0].metadata must map strings to "
        "strings, finite numbers or booleans"
    )
