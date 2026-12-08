"""Tests of `trialkit.core.jsontext`: the check that guards the JSON Lines writer, and the rule
about depth in the reader. They mirror `packages/core/test/json.test.ts`.
"""

from __future__ import annotations

import inspect
import json
import math
import sys
from collections import OrderedDict, defaultdict
from dataclasses import dataclass
from datetime import datetime
from enum import IntEnum
from pathlib import Path
from types import MappingProxyType
from typing import Any, ClassVar, NamedTuple

import pytest

from python.core.tests.support import nested, read_spec
from trialkit.core._jsontext import (
    ATTACHMENT_LEVELS,
    CHECK_DATA_LEVELS,
    CONFIG_LEVELS,
    MAX_DEPTH,
    SCORER_DATA_LEVELS,
    TOO_DEEP,
    exceeds_doubles,
    json_problem,
    json_text,
    nests_too_deep,
    non_finite_text,
    number_text,
    utf16_order,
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

    def test_counts_the_levels_again_after_a_container_ended(self) -> None:
        # Ten closed pairs, then one level too many: a count that fell too far at each end would
        # stay under the limit.
        assert nests_too_deep("[" + "[]" * 10 + "[" * MAX_DEPTH) is True
        assert nests_too_deep("[" + "[]" * 10 + "[" * (MAX_DEPTH - 1)) is False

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
            pytest.param(object(), "an object is not a JSON value", id="object"),
            ([1, [2, {"deep": Reply("hi")}]], "a Reply is not a JSON value"),
            (MappingProxyType({"a": 1}), "a mappingproxy is not a JSON value"),
            ({(1, 2): "a"}, "an object key must be a string, not a tuple"),
            ({1: "a"}, "an object key must be a string, not an int"),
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

    @pytest.mark.parametrize("canonical", [False, True])
    def test_reads_no_value_that_comes_after_the_first_problem(self, *, canonical: bool) -> None:
        class ReadsLater(dict[str, Any]):
            def __getitem__(self, key: str) -> Any:
                if key == "z":
                    raise RuntimeError("read after the first problem")
                return super().__getitem__(key)

        assert json_problem(ReadsLater(a=float("nan"), z=0), canonical=canonical) == (
            "NaN is not valid JSON"
        )

    def test_reads_no_value_of_a_refused_key(self) -> None:
        class Reads(dict[str, Any]):
            def __getitem__(self, key: str) -> Any:
                raise RuntimeError("read the value of a refused key")

        assert json_problem(Reads({"\ud800": 0}), canonical=True) == (
            "a string has a lone surrogate"
        )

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

    def test_names_cycles_in_arrays_and_objects(self) -> None:
        array: list[Any] = []
        array.append(array)
        mapping: dict[str, Any] = {}
        mapping["self"] = mapping
        assert json_problem(array) == "a value contains a cycle"
        assert json_problem(mapping, ATTACHMENT_LEVELS) == "a value contains a cycle"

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


# The largest int that a double holds. Halfway to the next double, which would be 2**1024, is
# `HALFWAY`: a tie rounds to the even double, so JavaScript reads that int as `Infinity`.
LARGEST = 2**1024 - 2**971
HALFWAY = 2**1024 - 2**970


class TestAnIntThatNoDoubleHolds:
    @pytest.mark.parametrize(
        ("number", "reason"),
        [
            (HALFWAY, "Infinity is not valid JSON"),
            (2**1024, "Infinity is not valid JSON"),
            (-HALFWAY, "-Infinity is not valid JSON"),
            (10**400, "Infinity is not valid JSON"),
            (10**4300, "Infinity is not valid JSON"),  # 4301 digits: `str` refuses to print it
            (-(10**5000), "-Infinity is not valid JSON"),
        ],
        ids=["halfway", "2**1024", "-halfway", "10**400", "10**4300", "-(10**5000)"],
    )
    def test_is_a_problem_where_the_value_sits_and_the_writer_refuses_it(
        self, number: int, reason: str
    ) -> None:
        assert json_problem(number) == reason
        assert json_problem([1, {"n": number}], SCORER_DATA_LEVELS) == reason
        with pytest.raises(ValueError, match=f"^{reason}$"):
            json_text(number)

    @pytest.mark.parametrize(
        "number",
        [LARGEST, -LARGEST, HALFWAY - 1, 2**53 + 1, 10**30, 2**63 - 1, -(2**63)],
        ids=["largest", "-largest", "halfway-1", "2**53+1", "10**30", "2**63-1", "-(2**63)"],
    )
    def test_is_no_problem_when_a_double_holds_it_and_the_writer_writes_that_double(
        self, number: int
    ) -> None:
        assert json_problem(number) is None
        assert float(json_text(number)) == float(number)

    def test_leaves_no_int_that_the_check_takes_for_the_writer_to_refuse(self) -> None:
        # The sweep crosses each edge in both signs: what the check takes, the writer writes.
        taken = refused = 0
        for edge in (2**53, LARGEST, HALFWAY):
            for offset in range(-3, 4):
                for number in (edge + offset, -(edge + offset)):
                    if json_problem(number) is None:
                        taken += 1
                        assert isinstance(json_text([number]), str), number
                    else:
                        refused += 1
                        assert exceeds_doubles(number), number
        assert taken > 0
        assert refused > 0

    @pytest.mark.parametrize("number", [0, -1, 2**53, -(2**53), 2**53 + 1, LARGEST])
    def test_is_one_that_is_not_beyond_the_doubles(self, number: int) -> None:
        assert exceeds_doubles(number) is False

    def test_has_the_text_of_infinity_in_a_message(self) -> None:
        assert non_finite_text(10**400) == "Infinity"
        assert non_finite_text(-(10**5000)) == "-Infinity"


_NUMBERS: list[dict[str, Any]] = read_spec("fixtures/numbers.json")["cases"]


class TestNumberText:
    @pytest.mark.parametrize("case", _NUMBERS, ids=lambda case: case["canonical"])
    def test_is_the_canonical_text_of_the_shared_fixture_in_an_event(
        self, case: dict[str, Any]
    ) -> None:
        # An event line writes a number as the canonical JSON of both languages does.
        assert json_text([case["value"]]) == f"[{case['canonical']}]"

    @pytest.mark.parametrize(
        ("number", "text"),
        [
            (1.0, "1"),
            (-0.0, "0"),
            (0, "0"),
            (-5.0, "-5"),
            (0.5, "0.5"),
            (-2.5, "-2.5"),
            (123456789.125, "123456789.125"),
            (1e15, "1000000000000000"),
            (1e16, "10000000000000000"),
            (12345678901234568.0, "12345678901234568"),
            (-1.2345678901234567e20, "-123456789012345670000"),
            (1e-5, "0.00001"),
            (-1.5e-6, "-0.0000015"),
            (1e21, "1e+21"),
            (1e-6, "0.000001"),
            (1e-7, "1e-7"),
            (1.5e-10, "1.5e-10"),
            (5e-324, "5e-324"),
            (2**53, "9007199254740992"),
            (2**53 + 1, "9007199254740992"),
            (2**63 - 1, "9223372036854776000"),
            (-(2**63), "-9223372036854776000"),
            (10**21, "1e+21"),
            (10**22, "1e+22"),
            (LARGEST, "1.7976931348623157e+308"),
        ],
    )
    def test_is_the_text_of_ecmascript_and_the_text_of_the_writer(
        self, number: float, text: str
    ) -> None:
        assert number_text(number) == text
        assert json_text([number]) == f"[{text}]"

    @pytest.mark.parametrize(
        ("number", "reason"),
        [
            (math.nan, "NaN"),
            (math.inf, "Infinity"),
            (-math.inf, "-Infinity"),
            (10**400, "Infinity"),
            (-(10**400), "-Infinity"),
        ],
        ids=["nan", "inf", "-inf", "10**400", "-(10**400)"],
    )
    def test_refuses_a_number_that_is_not_a_finite_double(self, number: float, reason: str) -> None:
        with pytest.raises(ValueError, match="is not valid JSON") as raised:
            number_text(number)
        assert str(raised.value) == f"{reason} is not valid JSON"


class TestOrderOfTheMembers:
    def test_walks_an_object_by_the_utf16_code_units_of_its_keys(self) -> None:
        # In UTF-16 the emoji (D83D DE00) sorts before the fullwidth mark (FF01), and by code
        # point (1F600 and FF01) it sorts after it.
        assert json_problem({"\uff01": math.inf, "😀": math.nan}) == "NaN is not valid JSON"
        assert json_problem({"\u0000": math.inf, "": {"": math.nan}}) == "NaN is not valid JSON"

    def test_goes_down_into_a_member_when_it_comes_to_it(self) -> None:
        assert json_problem({"a": {"x": {1, 2}}, "b": math.nan}) == "a set is not a JSON value"
        assert json_problem({"a": math.nan, "b": {"x": {1, 2}}}) == "NaN is not valid JSON"

    def test_sorts_with_a_key_that_orders_by_utf16_and_never_raises(self) -> None:
        names = ["\uff01", "😀", "a", "\ue000", "\U00010000", "\ud800"]
        expected = ["a", "\ud800", "\U00010000", "😀", "\ue000", "\uff01"]
        assert sorted(names, key=utf16_order) == expected

    def test_lists_array_indices_before_other_keys_in_insertion_order(self) -> None:
        assert json_text({"b": 1, "a": 2, "10": 3, "2": 4}) == '{"2":4,"10":3,"b":1,"a":2}'
        assert json_text(OrderedDict([("z", 1), ("a", [OrderedDict(y=1, b=2)])])) == (
            '{"z":1,"a":[{"y":1,"b":2}]}'
        )


class TestJsonText:
    # What `json.dumps` writes for these values, as the writer wrote them before it wrote numbers
    # as ECMAScript does: the strings, the structure and the separators have not changed.
    VALUES: ClassVar[list[Any]] = [
        "text",
        "",
        'a "quoted" \\ backslash',
        "line\nbreak\ttab\u0001control\u001f",
        "café 日本 😀 \u2028 \u00a0",
        {"é": "ü", "😀": ["😀"]},
        [],
        {},
        [[]],
        [{}, [[], {}]],
        (1, "two", None),
        {"a": [1, (2, 3), {"b": None, "c": True, "d": False}]},
        [0, -1, 7, 2**53, -(2**53)],
        Level.LOW,
        Point(1, 2),
        defaultdict(list, {"a": [1]}),
        Name("name"),
        {Name("key"): Name("value")},
        None,
        True,
        False,
    ]

    @pytest.mark.parametrize("value", VALUES, ids=lambda value: repr(value)[:30])
    def test_writes_the_text_that_json_dumps_writes(self, value: Any) -> None:
        expected = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        assert json_text(value) == expected

    def test_writes_a_lone_surrogate_as_an_escape_also_in_a_key(self) -> None:
        assert json_text({"k\ud83d": "cut \ud800"}) == '{"k\\ud83d":"cut \\ud800"}'

    @pytest.mark.parametrize(
        ("value", "message"),
        [
            (Reply("hi"), "a Reply is not a JSON value"),
            ({1, 2}, "a set is not a JSON value"),
            (b"ab", "a bytes is not a JSON value"),
            (object(), "an object is not a JSON value"),
            ([1, [Path("x")]], "a PosixPath is not a JSON value"),
            ({1: "a"}, "an object key must be a string, not an int"),
            ({(1, 2): "a"}, "an object key must be a string, not a tuple"),
        ],
        ids=["dataclass", "set", "bytes", "object", "path", "int key", "tuple key"],
    )
    def test_refuses_what_is_not_json_with_the_reason_of_the_check(
        self, value: Any, message: str
    ) -> None:
        if "PosixPath" in message:
            message = f"a {type(Path('x')).__name__} is not a JSON value"
        with pytest.raises(TypeError) as raised:
            json_text(value)
        assert str(raised.value) == message
        assert json_problem(value) == message

    def test_refuses_a_value_that_is_too_deep_or_holds_itself(self) -> None:
        array: list[Any] = []
        array.append(array)
        assert isinstance(json_text(nested(MAX_DEPTH, "objects")), str)
        for value in (nested(MAX_DEPTH + 1, "arrays"), nested(MAX_DEPTH + 1, "objects"), array):
            with pytest.raises(ValueError, match=TOO_DEEP):
                json_text(value)

    def test_does_not_use_the_stack_of_the_caller_for_each_level(self) -> None:
        limit = sys.getrecursionlimit()
        sys.setrecursionlimit(len(inspect.stack(0)) + 60)
        try:
            text = json_text(nested(MAX_DEPTH, "arrays"))
        finally:
            sys.setrecursionlimit(limit)
        assert text == "[" * MAX_DEPTH + "]" * MAX_DEPTH


def test_the_writer_counts_the_levels_again_after_a_container_ended() -> None:
    # `[[]]` closes two levels before the second item starts: a count that fell too far at each
    # end would let that item have more levels than the limit.
    assert json_text([[[]], nested(MAX_DEPTH - 1, "arrays")]).startswith("[[[]],[")
    with pytest.raises(ValueError, match=TOO_DEEP):
        json_text([[[]], nested(MAX_DEPTH, "arrays")])
