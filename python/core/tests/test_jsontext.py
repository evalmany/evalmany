"""Tests of `trialkit.core.jsontext`: the check that guards the JSON Lines writer, and the rule
about depth in the reader. They mirror `packages/core/test/json.test.ts`.
"""

from __future__ import annotations

import inspect
import sys
from collections import OrderedDict, defaultdict
from dataclasses import dataclass
from datetime import datetime
from enum import IntEnum
from pathlib import Path
from types import MappingProxyType
from typing import Any, NamedTuple

import pytest

from python.core.tests.support import nested
from trialkit.core.jsontext import (
    ATTACHMENT_LEVELS,
    CHECK_DATA_LEVELS,
    CONFIG_LEVELS,
    MAX_DEPTH,
    SCORER_DATA_LEVELS,
    TOO_DEEP,
    json_problem,
    json_text,
    nests_too_deep,
    non_finite_text,
)


@dataclass
class Reply:
    text: str


class Level(IntEnum):
    LOW = 1


class Point(NamedTuple):
    x: int
    y: int


class Name(str):
    __slots__ = ()


class TestNestsTooDeep:
    @pytest.mark.parametrize("opener", ["[", '{"k":'])
    def test_takes_as_many_levels_as_the_limit_and_refuses_one_more(self, opener: str) -> None:
        assert nests_too_deep(opener * MAX_DEPTH) is False
        assert nests_too_deep(opener * (MAX_DEPTH + 1)) is True

    def test_adds_the_levels_of_arrays_and_of_objects(self) -> None:
        assert nests_too_deep('{"k":[' * 250) is False
        assert nests_too_deep('{"k":[' * 251) is True

    def test_counts_a_closed_level_no_more(self) -> None:
        assert nests_too_deep("[]" * (MAX_DEPTH * 2)) is False
        assert nests_too_deep("[" * MAX_DEPTH + "]" * MAX_DEPTH + "[") is False

    def test_does_not_count_a_bracket_or_a_brace_in_a_string(self) -> None:
        assert nests_too_deep('"' + "[{" * MAX_DEPTH + '"') is False
        # An escaped quote does not end the string.
        assert nests_too_deep('"say \\"' + "[" * (MAX_DEPTH + 1) + '\\" now"') is False
        # An unfinished string goes to the end of the text.
        assert nests_too_deep('"' + "[" * (MAX_DEPTH + 1)) is False
        # A backslash takes one character: here it takes the other backslash, so the quote ends it.
        assert nests_too_deep('"\\\\"' + "[" * (MAX_DEPTH + 1)) is True

    def test_gives_an_answer_for_a_text_that_is_not_json_as_typescript_does(self) -> None:
        assert nests_too_deep("[" * 20000) is True
        assert nests_too_deep("]" * 10 + "[" * MAX_DEPTH) is False
        assert nests_too_deep("") is False

    def test_takes_a_long_text_that_has_few_brackets(self) -> None:
        assert nests_too_deep('{"text":"' + "x" * 100_000 + '"}') is False


class TestJsonProblem:
    @pytest.mark.parametrize(
        "value",
        [
            "text",
            "",
            "cut \ud83d",
            {"\ud83d": 1},
            0,
            -1,
            2.5,
            10**30,
            1e300,
            True,
            None,
            [],
            (),
            {},
            {"a": [1, (2, 3), {"b": None}]},
            Level.LOW,
            Point(1, 2),
            OrderedDict(a=1),
            defaultdict(list, {"a": [1]}),
            Name("name"),
            {Name("key"): 1},
        ],
        ids=repr,
    )
    def test_takes_what_the_writer_writes(self, value: Any) -> None:
        assert json_problem(value) is None
        assert isinstance(json_text(value), str)

    @pytest.mark.parametrize(
        ("value", "reason"),
        [
            (float("nan"), "NaN is not valid JSON"),
            (float("inf"), "Infinity is not valid JSON"),
            (float("-inf"), "-Infinity is not valid JSON"),
            ([1, [float("nan")]], "NaN is not valid JSON"),
            ({"a": {"b": float("inf")}}, "Infinity is not valid JSON"),
            (Reply("hi"), "a Reply is not a JSON value"),
            (datetime(2026, 11, 1), "a datetime is not a JSON value"),
            (Path("results"), "a PosixPath is not a JSON value"),
            ({1, 2}, "a set is not a JSON value"),
            (b"ab", "a bytes is not a JSON value"),
            (object(), "a object is not a JSON value"),
            ([1, [2, {"deep": Reply("hi")}]], "a Reply is not a JSON value"),
            (MappingProxyType({"a": 1}), "a mappingproxy is not a JSON value"),
            ({(1, 2): "a"}, "an object key must be a string, not a tuple"),
            ({1: "a"}, "an object key must be a string, not a int"),
            ({None: "a"}, "an object key must be a string, not a NoneType"),
            (nested(MAX_DEPTH + 1, "arrays"), TOO_DEEP),
            (nested(MAX_DEPTH + 1, "objects"), TOO_DEEP),
        ],
        ids=lambda item: repr(item)[:40],
    )
    def test_gives_the_reason_that_a_value_is_not_json(self, value: Any, reason: str) -> None:
        if isinstance(value, Path):
            reason = f"a {type(value).__name__} is not a JSON value"
        assert json_problem(value) == reason

    def test_agrees_with_the_writer_about_each_value_that_it_refuses(self) -> None:
        # What json.dumps refuses, the check refuses too, so that the writer never fails later.
        for value in [
            float("nan"),
            Reply("hi"),
            {1, 2},
            b"ab",
            object(),
            {(1, 2): "a"},
            [Path("x")],
            MappingProxyType({}),
        ]:
            assert json_problem(value) is not None, value
            with pytest.raises((TypeError, ValueError)):
                json_text(value)

    @pytest.mark.parametrize("of", ["arrays", "objects"])
    @pytest.mark.parametrize(
        "levels", [ATTACHMENT_LEVELS, CHECK_DATA_LEVELS, CONFIG_LEVELS, SCORER_DATA_LEVELS]
    )
    def test_counts_the_levels_of_the_event_that_hold_the_value(self, levels: int, of: Any) -> None:
        deepest = MAX_DEPTH - levels
        assert json_problem(nested(deepest, of), levels) is None
        assert json_problem(nested(deepest + 1, of), levels) == TOO_DEEP

    def test_has_the_levels_of_each_event(self) -> None:
        assert (ATTACHMENT_LEVELS, SCORER_DATA_LEVELS, CHECK_DATA_LEVELS, CONFIG_LEVELS) == (
            1,
            3,
            1,
            1,
        )

    def test_gives_a_value_that_holds_itself_the_reason_of_a_value_that_is_too_deep(self) -> None:
        array: list[Any] = []
        array.append(array)
        mapping: dict[str, Any] = {}
        mapping["self"] = mapping
        assert json_problem(array) == TOO_DEEP
        assert json_problem(mapping, ATTACHMENT_LEVELS) == TOO_DEEP

    def test_does_not_use_the_stack_of_the_caller_for_each_level(self) -> None:
        limit = sys.getrecursionlimit()
        sys.setrecursionlimit(len(inspect.stack(0)) + 60)
        try:
            assert json_problem(nested(MAX_DEPTH, "arrays")) is None
            assert json_problem(nested(100_000, "objects")) == TOO_DEEP
        finally:
            sys.setrecursionlimit(limit)

    def test_finds_the_first_problem_in_the_order_of_the_text(self) -> None:
        assert json_problem([float("nan"), {1, 2}]) == "NaN is not valid JSON"
        assert json_problem([{1, 2}, float("nan")]) == "a set is not a JSON value"
        assert json_problem([[{1, 2}], float("nan")]) == "a set is not a JSON value"

    def test_writes_the_value_that_it_took_at_the_deepest_level(self) -> None:
        text = json_text(nested(MAX_DEPTH - ATTACHMENT_LEVELS, "arrays"))
        assert text == "[" * (MAX_DEPTH - 1) + "]" * (MAX_DEPTH - 1)


class TestNonFiniteText:
    @pytest.mark.parametrize(
        ("number", "text"),
        [(float("nan"), "NaN"), (float("inf"), "Infinity"), (float("-inf"), "-Infinity")],
    )
    def test_is_the_text_of_ecmascript(self, number: float, text: str) -> None:
        assert non_finite_text(number) == text
