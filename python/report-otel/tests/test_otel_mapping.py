"""Tests of the attributes of recorded spans. They mirror `recordedAttributes` in `otel.test.ts`.

A string, a number, a boolean and a list of one of them stay attributes. An object, a list of mixed
values and `null` become JSON text, as `JSON.stringify` writes it. `spec/fixtures/otel-export`
pins the same rows for both languages: these tests pin the edges of the Python types.
"""

from __future__ import annotations

from typing import Any

import pytest

from trialkit.report_otel._mapping import recorded_attributes


def converted(**attributes: Any) -> dict[str, Any]:
    return dict(recorded_attributes(attributes))


class TestWhatStaysAnAttribute:
    @pytest.mark.parametrize(
        "value",
        ["text", "", 3, 2.5, 0, True, False, ["a", "b"], [1, 2.5], [True, False], []],
        ids=repr,
    )
    def test_a_primitive_and_a_list_of_one_kind(self, value: Any) -> None:
        assert converted(key=value) == {"key": value}

    @pytest.mark.parametrize(
        ("value", "expected"),
        [
            (chr(0xD83D), "�"),
            (chr(0xDE00), "�"),
            ("\ud83d\ude00", "😀"),
            ("😀", "😀"),
            (["\ud83d", "\ude00", "\ud83d\ude00", "😀"], ["�", "�", "😀", "😀"]),
        ],
        ids=repr,
    )
    def test_text_matches_javascript_utf8_encoding(self, value: Any, expected: Any) -> None:
        assert converted(key=value) == {"key": expected}


class TestWhatBecomesJsonText:
    @pytest.mark.parametrize(
        ("value", "text"),
        [
            (None, "null"),
            ({"id": 42}, '{"id":42}'),
            ({}, "{}"),
            ([True, 2], "[true,2]"),
            ([1, True], "[1,true]"),
            (["a", 1], '["a",1]'),
            ([None, 1], "[null,1]"),
            ([1, None], "[1,null]"),
            ([[1], [2]], "[[1],[2]]"),
            ([{"a": 1}], '[{"a":1}]'),
            # JavaScript lists the keys that are array indexes first, in order.
            ({"b": 1, "2": 2, "1": 3}, '{"1":3,"2":2,"b":1}'),
            ({"n": 1e21, "m": 5e-7, "w": 1.0, "z": -0.0}, '{"n":1e+21,"m":5e-7,"w":1,"z":0}'),
            ({"text": "é😀\u2028"}, '{"text":"é😀\u2028"}'),
            ({"cut": "\ud83d"}, '{"cut":"\\ud83d"}'),
        ],
        ids=repr,
    )
    def test_an_object_a_mixed_list_and_null(self, value: Any, text: str) -> None:
        assert converted(key=value) == {"key": text}


class TestNumbersBeyondADouble:
    @pytest.mark.parametrize("value", [2**53, -(2**53), 2**53 - 1])
    def test_a_whole_number_that_a_double_holds_stays_a_whole_number(self, value: int) -> None:
        result = converted(key=value)["key"]

        assert result == value
        assert type(result) is int

    @pytest.mark.parametrize("value", [2**53 + 1, -(2**53) - 1, 10**30, 2**63, 2**100])
    def test_a_larger_one_is_the_double_that_it_becomes(self, value: int) -> None:
        # JavaScript has no integer of more than 53 bits, and an exporter that takes an int of more
        # than 64 bits fails for the whole batch of spans.
        result = converted(key=value)["key"]

        assert type(result) is float
        assert result == float(value)

    def test_the_numbers_of_a_list_are_converted_one_by_one(self) -> None:
        assert converted(key=[1, 2**60, 2.5])["key"] == [1, float(2**60), 2.5]

    def test_a_boolean_is_not_a_number(self) -> None:
        assert converted(key=True)["key"] is True
        assert converted(key=[True, True])["key"] == [True, True]
