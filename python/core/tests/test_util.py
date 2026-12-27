"""Tests of the helpers that `evalmany.core.util` and `evalmany.core.internal` export.

They mirror `packages/core/test/util.test.ts`. The fixtures of canonical JSON in `spec/` are shared
with the TypeScript tests.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import decimal
import gc
import hashlib
import inspect
import json
import math
import random
import re
import sys
import threading
from collections import OrderedDict, UserDict
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType
from typing import Any, TypedDict

import pytest

import evalmany.core
from evalmany.core import EvalCase, cases_from_rows, internal, util
from evalmany.core._jsontext import MAX_DEPTH
from evalmany.core._util import (
    MAX_CASE_FILE_DEPTH,
    _call_in_worker,
    call_in_thread,
    canonical_json,
    case_row,
    case_row_too_deep,
    check_paths,
    describe_value,
    error_message,
    is_plain_object,
    js_number,
    json_levels,
    plain_result,
    retrieve_exception,
    sha256_hex,
    to_fixed,
    trim_text,
    utf16_order,
    whole_number,
)
from python.core.tests.support import asynctest, nested, read_spec, revive


@pytest.mark.parametrize("kind", ["future", "task"])
def test_refusal_cancels_work_before_a_paused_owner_resumes(kind: str) -> None:
    owner = asyncio.new_event_loop()
    entered: list[str] = []

    async def work() -> None:
        entered.append("ran")

    pending = owner.create_future() if kind == "future" else owner.create_task(work())
    try:
        with pytest.raises(TypeError, match="filter must return a plain value"):
            plain_result("filter", pending)
        assert not owner.is_running()
        owner.run_until_complete(asyncio.sleep(0))
        assert entered == []
        assert pending.cancelled()
    finally:
        if not pending.done():
            pending.cancel()
            owner.run_until_complete(asyncio.sleep(0))
        owner.close()


def _documented(module: Any) -> None:
    for name in module.__all__:
        if name not in {
            "MAX_CASE_FILE_DEPTH",
            "MAX_LOG_BYTES",
            "MAX_PCM_BYTES",
            "MAX_SPEECH_SEGMENTS",
        }:
            assert callable(getattr(module, name))
            assert getattr(module, name).__doc__, f"{name} has no documentation"


class TestModule:
    def test_util_exports_the_helpers_for_custom_scorers_and_nothing_else(self) -> None:
        assert sorted(util.__all__) == [
            "canonical_json",
            "describe_value",
            "error_message",
            "is_plain_object",
            "score_interval",
            "sha256_hex",
            "to_fixed",
            "trim_text",
        ]
        _documented(util)

    def test_internal_helpers_are_documented(self) -> None:
        _documented(internal)

    def test_a_helper_is_in_one_module_only(self) -> None:
        assert not set(util.__all__) & set(internal.__all__)

    def test_json_levels_is_not_exported(self) -> None:
        # Core uses it, and its tests import it from the module that defines it.
        assert "json_levels" not in {*util.__all__, *internal.__all__, *evalmany.core.__all__}

    def test_is_not_exported_by_the_root_of_the_package(self) -> None:
        # The root has the API of core. The helpers are in the submodules, as in TypeScript.
        for name in (*util.__all__, *internal.__all__):
            assert name not in evalmany.core.__all__


class TestRetrieveException:
    @staticmethod
    def failed_future(*, callback: bool) -> list[dict[str, Any]]:
        """The reports that asyncio makes for a future that failed and that nobody awaits."""

        async def run() -> list[dict[str, Any]]:
            loop = asyncio.get_running_loop()
            reports: list[dict[str, Any]] = []
            loop.set_exception_handler(lambda _loop, context: reports.append(context))
            future: asyncio.Future[None] = loop.create_future()
            if callback:
                future.add_done_callback(retrieve_exception)
            future.set_exception(RuntimeError("failed"))
            await asyncio.sleep(0)
            del future
            gc.collect()
            return reports

        return asyncio.run(run())

    def test_marks_the_error_of_a_future_as_read(self) -> None:
        assert self.failed_future(callback=True) == []

    def test_is_what_keeps_asyncio_from_reporting_the_error(self) -> None:
        (report,) = self.failed_future(callback=False)

        assert "never retrieved" in report["message"]

    def test_leaves_a_cancelled_future_alone(self) -> None:
        async def run() -> None:
            future: asyncio.Future[None] = asyncio.get_running_loop().create_future()
            future.add_done_callback(retrieve_exception)
            future.cancel()
            await asyncio.sleep(0)

        asyncio.run(run())


class TestUtf16Order:
    def test_orders_by_code_units_as_javascript_does(self) -> None:
        assert sorted(["\uff5e", "\U00010000", "a"], key=utf16_order) == [
            "a",
            "\U00010000",
            "\uff5e",
        ]


class TestTrimText:
    @pytest.mark.parametrize(
        ("value", "expected"),
        [
            ("\ufeff \tanswer\r\n\ufeff", "answer"),
            ("\u0085answer\u0085", "\u0085answer\u0085"),
            ("\u001fanswer\u001f", "\u001fanswer\u001f"),
        ],
    )
    def test_uses_ecmascript_whitespace(self, value: str, expected: str) -> None:
        assert trim_text(value) == expected


class TestToFixed:
    """`to_fixed` is `Number.prototype.toFixed`: the rows of `spec/fixtures/cli/format-rules.json`
    are shared with the tests of the command line in both languages."""

    @pytest.mark.parametrize("row", read_spec("fixtures/cli/format-rules.json")["fixed"], ids=str)
    def test_writes_the_text_that_the_shared_rows_give(self, row: dict[str, Any]) -> None:
        assert to_fixed(float(row["number"]), row["digits"]) == row["text"]

    def test_rounds_the_exact_value_of_the_double_and_a_tie_to_the_larger_magnitude(self) -> None:
        # `format(2.5, ".0f")` is "2", and the double that 1.005 stands for is below 1.005.
        assert to_fixed(2.5, 0) == "3"
        assert to_fixed(-2.5, 0) == "-3"
        assert to_fixed(0.5, 0) == "1"
        assert to_fixed(1.005, 2) == "1.00"
        assert to_fixed(0.125, 2) == "0.13"
        assert to_fixed(0.1 + 0.2, 1) == "0.3"

    def test_keeps_the_minus_of_a_negative_number_that_rounds_to_zero_but_not_of_negative_zero(
        self,
    ) -> None:
        assert to_fixed(-0.0001, 2) == "-0.00"
        assert to_fixed(-0.0, 2) == "0.00"

    def test_writes_no_point_without_places_and_pads_the_places(self) -> None:
        assert to_fixed(7, 0) == "7"
        assert to_fixed(0.05, 3) == "0.050"
        assert to_fixed(1234.5, 1) == "1234.5"
        assert to_fixed(0, 1) == "0.0"

    def test_writes_the_number_text_from_1e21_and_for_a_number_that_is_not_finite(self) -> None:
        assert to_fixed(1e21, 2) == "1e+21"
        assert to_fixed(-1.5e300, 1) == "-1.5e+300"
        assert to_fixed(999999999999999900000.0, 1) == "999999999999999868928.0"
        assert to_fixed(math.nan, 1) == "NaN"
        assert to_fixed(math.inf, 1) == "Infinity"
        assert to_fixed(-math.inf, 1) == "-Infinity"

    def test_agrees_with_exact_decimal_rounding_half_up_on_many_doubles(self) -> None:
        # `Decimal(float)` is the exact value of the double. The test sets a context of its own.
        generator = random.Random(20260507)
        values = [generator.random() * 10 ** generator.randint(-6, 15) for _ in range(2000)]
        values += [index / 8 for index in range(-40, 41)] + [index / 1000 for index in range(1001)]
        context = decimal.Context(prec=200, rounding=decimal.ROUND_HALF_UP)
        for value in values:
            for digits in (0, 1, 3):
                exact = context.quantize(
                    decimal.Decimal(abs(value)), decimal.Decimal(1).scaleb(-digits)
                )
                sign = "-" if value < 0 else ""
                assert to_fixed(value, digits) == f"{sign}{exact:f}", (value, digits)

    def test_ignores_the_decimal_context_of_the_caller(self) -> None:
        with decimal.localcontext() as context:
            context.prec = 3
            context.rounding = decimal.ROUND_DOWN
            assert to_fixed(1234.5678, 2) == "1234.57"

    @pytest.mark.parametrize("digits", [-1, 101, 1.5, True, None, "2"])
    def test_refuses_places_that_ecmascript_refuses(self, digits: Any) -> None:
        with pytest.raises(ValueError, match=r"to_fixed: digits must be an integer from 0 to 100"):
            to_fixed(1.0, digits)


class TestJsonLevels:
    @pytest.mark.parametrize(
        ("value", "levels"),
        [
            ("text", 0),
            (5, 0),
            (None, 0),
            ([], 1),
            ({}, 1),
            ([[]], 2),
            ({"a": [{}]}, 3),
            ([[1], [[[]]]], 4),
            ([[[[1]]]], 4),
            (([[]],), 3),
        ],
        ids=lambda value: json.dumps(value) if isinstance(value, list | dict) else repr(value),
    )
    def test_counts_the_levels_of_arrays_and_objects(self, value: Any, levels: int) -> None:
        assert json_levels(value) == levels

    def test_does_not_recurse_so_a_value_of_100000_levels_is_counted(self) -> None:
        assert json_levels(nested(100_000, "arrays")) == 100_000
        assert json_levels(nested(100_000, "objects")) == 100_000

    def test_counts_a_set_as_a_scalar(self) -> None:
        assert json_levels([{1, 2}]) == 1


class TestCaseRowTooDeep:
    def test_accepts_the_limit_and_rejects_one_level_more(self) -> None:
        assert MAX_CASE_FILE_DEPTH == 64
        row = nested(MAX_CASE_FILE_DEPTH - 2, "arrays")
        assert not case_row_too_deep(row)
        assert case_row_too_deep([row])


class TestCaseRow:
    def test_gives_id_and_input_and_the_fields_that_have_a_value(self) -> None:
        case = EvalCase(
            "a",
            {"q": 1},
            expected=["x"],
            tags=("t", "u"),
            metadata={"k": 1},
            skip="later",
            xfail="bug",
        )

        row = case_row(case)

        assert row == {
            "id": "a",
            "input": {"q": 1},
            "expected": ["x"],
            "tags": ["t", "u"],
            "metadata": {"k": 1},
            "skip": "later",
            "xfail": "bug",
        }
        assert list(row) == ["id", "input", "expected", "tags", "metadata", "skip", "xfail"]
        assert isinstance(row["tags"], list)

    def test_leaves_out_none_and_empty_tags_and_metadata_but_keeps_a_none_input(self) -> None:
        assert case_row(EvalCase("a", None)) == {"id": "a", "input": None}
        assert case_row(EvalCase("a", "x", tags=[], metadata={})) == {"id": "a", "input": "x"}

    @pytest.mark.parametrize("expected", [0, False, "", [], {}], ids=repr)
    def test_keeps_a_falsy_expected_value(self, expected: object) -> None:
        assert case_row(EvalCase("a", "x", expected=expected))["expected"] == expected

    def test_gives_new_containers_for_tags_and_metadata(self) -> None:
        tags, metadata = ["t"], {"k": "v"}
        row = case_row(EvalCase("a", "x", tags=tags, metadata=metadata))

        row["tags"].append("changed")
        row["metadata"]["k"] = "changed"

        assert tags == ["t"]
        assert metadata == {"k": "v"}

    def test_is_what_cases_from_rows_reads_back(self) -> None:
        case = EvalCase("a", {"q": [1, 2]}, expected="x", tags=["t"], metadata={"k": True})

        assert cases_from_rows([case_row(case)], source="rows") == [case]


class CanonicalCase(TypedDict):
    value: Any
    canonical: str


_NUMBERS: list[CanonicalCase] = read_spec("fixtures/numbers.json")["cases"]
_CANONICAL = read_spec("fixtures/canonical-json.json")


class TestCanonicalJson:
    @pytest.mark.parametrize("case", _NUMBERS, ids=lambda c: c["canonical"])
    def test_formats_numbers_like_ecmascript(self, case: CanonicalCase) -> None:
        assert canonical_json(case["value"]) == case["canonical"]

    def test_formats_numbers_the_same_in_any_decimal_context(self) -> None:
        with decimal.localcontext(decimal.Context(prec=5)):
            for case in _NUMBERS:
                assert canonical_json(case["value"]) == case["canonical"]

    @pytest.mark.parametrize("case", _CANONICAL["cases"], ids=lambda c: c["canonical"])
    def test_formats_strings_and_objects_like_typescript(self, case: CanonicalCase) -> None:
        assert canonical_json(case["value"]) == case["canonical"]

    @pytest.mark.parametrize("row", _CANONICAL["invalid"], ids=lambda row: row["why"])
    def test_rejects_what_the_fixture_rejects_with_its_reason(self, row: dict[str, Any]) -> None:
        with pytest.raises(TypeError) as raised:
            canonical_json(revive(row["value"]))
        assert str(raised.value) == f"canonical_json: {row['reason']}"

    @pytest.mark.parametrize(
        ("members", "reason"),
        [
            ({"a": math.nan, "z": 0}, "NaN is not valid JSON"),
            ({"\ud800": 0}, "a string has a lone surrogate"),
        ],
        ids=["a later member", "the key's own value"],
    )
    def test_reads_no_value_that_comes_after_the_first_problem(
        self, members: dict[str, Any], reason: str
    ) -> None:
        class ReadsLater(dict[str, Any]):
            def __getitem__(self, key: str) -> Any:
                if key in ("z", "\ud800"):
                    raise RuntimeError("read after the first problem")
                return super().__getitem__(key)

        with pytest.raises(TypeError) as raised:
            canonical_json(ReadsLater(members))
        assert str(raised.value) == f"canonical_json: {reason}"

    def test_has_the_depth_limit_of_the_fixture(self) -> None:
        assert _CANONICAL["limit"]["levels"] == MAX_DEPTH

    @pytest.mark.parametrize("of", ["arrays", "objects"])
    def test_writes_as_many_levels_as_the_limit(self, of: Any) -> None:
        levels = _CANONICAL["limit"]["levels"]
        text = canonical_json(nested(levels, of))
        assert text.startswith("[" * levels if of == "arrays" else '{"k":{"k":')
        assert len(text) >= 2 * levels

    @pytest.mark.parametrize("of", ["arrays", "objects"])
    def test_rejects_one_level_more(self, of: Any) -> None:
        with pytest.raises(TypeError) as raised:
            canonical_json(nested(_CANONICAL["limit"]["levels"] + 1, of))
        assert str(raised.value) == f"canonical_json: {_CANONICAL['limit']['reason']}"

    def test_names_a_cycle_instead_of_reporting_depth(self) -> None:
        array: list[Any] = []
        array.append(array)
        mapping: dict[str, Any] = {}
        mapping["self"] = mapping
        for cycle in (array, mapping):
            with pytest.raises(TypeError) as raised:
                canonical_json(cycle)
            assert str(raised.value) == "canonical_json: a value contains a cycle"

    def test_does_not_use_the_stack_of_the_caller_for_each_level(self) -> None:
        # A function that calls itself needs one frame for each level, or two with a generator.
        limit = sys.getrecursionlimit()
        sys.setrecursionlimit(len(inspect.stack(0)) + 60)
        try:
            text = canonical_json(nested(MAX_DEPTH, "arrays"))
            with pytest.raises(TypeError):
                canonical_json(nested(MAX_DEPTH + 1, "objects"))
        finally:
            sys.setrecursionlimit(limit)
        assert text == "[" * MAX_DEPTH + "]" * MAX_DEPTH

    @pytest.mark.parametrize("value", [float("nan"), object(), b"ab", {1, 2}, {1: "a"}, 10**400])
    def test_rejects_values_that_are_not_json_values(self, value: object) -> None:
        with pytest.raises(TypeError, match="canonical_json"):
            canonical_json(value)

    @pytest.mark.parametrize(
        ("number", "reason"),
        [
            (10**400, "Infinity"),
            (-(10**400), "-Infinity"),
            (10**4300, "Infinity"),  # 4301 digits: `str` raises a ValueError for it
            (-(10**5000), "-Infinity"),
        ],
        ids=["10**400", "-(10**400)", "10**4300", "-(10**5000)"],
    )
    def test_refuses_an_int_that_no_double_holds_with_a_type_error_that_has_no_digits(
        self, number: int, reason: str
    ) -> None:
        with pytest.raises(TypeError) as raised:
            canonical_json([number])
        assert str(raised.value) == f"canonical_json: {reason} is not valid JSON"

    def test_reports_the_first_problem_in_the_order_of_the_text(self) -> None:
        # The members are in the order of the UTF-16 code units of their keys. A key that has a
        # lone surrogate is refused when its member comes, and not before the other members.
        with pytest.raises(TypeError) as raised:
            canonical_json({"\udc00": [], "": math.nan})
        assert str(raised.value) == "canonical_json: NaN is not valid JSON"
        with pytest.raises(TypeError) as raised:
            canonical_json({"😀": math.nan, "\ud800": 1})
        assert str(raised.value) == "canonical_json: a string has a lone surrogate"
        with pytest.raises(TypeError) as raised:
            canonical_json({"\uff01": math.inf, "😀": math.nan})
        assert str(raised.value) == "canonical_json: NaN is not valid JSON"

    def test_gives_equal_text_for_equal_values_whatever_their_key_order(self) -> None:
        assert (
            canonical_json({"b": 2, "a": [1, {"d": 4, "c": 3}]}) == '{"a":[1,{"c":3,"d":4}],"b":2}'
        )
        assert canonical_json({"a": 1, "b": 2}) == canonical_json({"b": 2, "a": 1})

    def test_writes_any_mapping_with_string_keys_as_an_object(self) -> None:
        expected = '{"a":1,"b":2}'
        assert canonical_json(OrderedDict([("b", 2), ("a", 1)])) == expected
        assert canonical_json(MappingProxyType({"b": 2, "a": 1})) == expected


class TestSha256Hex:
    def test_gives_64_lowercase_hex_digits_without_a_prefix(self) -> None:
        assert sha256_hex("abc") == (
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        )

    @pytest.mark.parametrize("text", ["", "héllo 😀", "line\r\nend"])
    def test_hashes_the_utf_8_bytes_of_the_text(self, text: str) -> None:
        assert sha256_hex(text) == hashlib.sha256(text.encode("utf-8")).hexdigest()
        assert re.fullmatch(r"[0-9a-f]{64}", sha256_hex(text))

    def test_cannot_hash_a_lone_surrogate_and_says_so(self) -> None:
        # TypeScript writes U+FFFD for it. The hash would differ, so Python refuses.
        with pytest.raises(UnicodeEncodeError):
            sha256_hex("\ud800")


@dataclass
class Point:
    x: int


class TestDescribeValue:
    @pytest.mark.parametrize(
        ("value", "text"),
        [
            (None, "null"),
            (True, "true"),
            (False, "false"),
            (0, "0"),
            (-3, "-3"),
            (1.5, "1.5"),
            (3.0, "3"),
            (1e21, "1e+21"),
            (math.nan, "NaN"),
            (math.inf, "Infinity"),
            (-math.inf, "-Infinity"),
            ("", '""'),
            ("3", '"3"'),
            ('say "hi"', '"say \\"hi\\""'),
            ("é", '"é"'),
            ([], "[]"),
            ([1, "a", None], '[1,"a",null]'),
            ((1, 2), "[1,2]"),
            ({}, "{}"),
            ({"x": 1, "y": [True]}, '{"x":1,"y":[true]}'),
            ({1: "a"}, '{"1":"a"}'),
            ({"b": 1, "1": 2}, '{"1":2,"b":1}'),
            ({2: "a", 1: "b", "x": 3}, '{"1":"b","2":"a","x":3}'),
            (10**400, "Infinity"),
            pytest.param(-(10**5000), "-Infinity", id="a 5001 digit negative int"),
            (Point(1), "Point(x=1)"),
        ],
    )
    def test_gives_the_json_text(self, value: object, text: str) -> None:
        assert describe_value(value) == text

    def test_clips_a_long_text_to_200_characters(self) -> None:
        text = describe_value("x" * 500)
        assert text == '"' + "x" * 199 + "…"
        assert len(text) == 201

    def test_does_not_clip_a_text_of_200_characters(self) -> None:
        assert describe_value("x" * 198) == '"' + "x" * 198 + '"'

    def test_does_not_raise_for_a_cycle(self) -> None:
        cycle: list[Any] = []
        cycle.append(cycle)
        assert isinstance(describe_value(cycle), str)
        mapping: dict[str, Any] = {}
        mapping["self"] = mapping
        assert isinstance(describe_value(mapping), str)

    def test_stops_reading_a_value_where_the_text_that_it_shows_ends(self) -> None:
        class Counting(list[int]):
            read = 0

            def __iter__(self) -> Iterator[int]:
                for item in super().__iter__():
                    Counting.read += 1
                    yield item

        text = describe_value(Counting(range(1_000_000)))
        assert text.startswith("[0,1,2,3,")
        assert text.endswith("…")
        assert Counting.read < 100

    def test_does_not_raise_for_an_object_that_raises_on_repr(self) -> None:
        class Hostile:
            def __repr__(self) -> str:
                raise RuntimeError("repr is hostile")

        assert describe_value(Hostile()) == "[unprintable value]"
        assert describe_value([Hostile()]) == "[unprintable value]"

    def test_lists_the_keys_of_an_object_in_the_order_of_javascript(self) -> None:
        # The keys that are array indices come first, in ascending order, and then the others in the
        # order of insertion. An index is an integer from 0 to 2**32 - 2 in canonical text.
        keys = ["b", "10", "2", "1", "4294967295", "01", "-1", "4294967294", "9007199254740993"]
        keys += ["1.5", "0"]
        text = describe_value(dict.fromkeys(keys, 0))
        assert list(json.loads(text)) == [
            *["0", "1", "2", "10", "4294967294"],
            *["b", "4294967295", "01", "-1", "9007199254740993", "1.5"],
        ]

    def test_does_not_raise_for_an_integer_that_is_too_long_to_print(self) -> None:
        assert describe_value(10**5000) == "Infinity"

    def test_gives_the_same_text_in_any_decimal_context(self) -> None:
        with decimal.localcontext(decimal.Context(prec=2)):
            assert describe_value(1234.5678) == "1234.5678"


class TestJsNumber:
    @pytest.mark.parametrize(
        ("value", "text"),
        [
            (0, "0"),
            (-0.0, "0"),
            (3.0, "3"),
            (0.1, "0.1"),
            (1e-7, "1e-7"),
            (123456789012345678, "123456789012345680"),
            (2**63 - 1, "9223372036854776000"),
            (10**400, "Infinity"),
            (-(10**400), "-Infinity"),
            (math.nan, "NaN"),
            (math.inf, "Infinity"),
            (-math.inf, "-Infinity"),
        ],
    )
    def test_prints_a_number_as_ecmascript_does(self, value: float, text: str) -> None:
        assert js_number(value) == text

    def test_the_text_of_a_number_matches_the_pattern_of_a_json_number(self) -> None:
        pattern = re.compile(r"-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?")
        for value in (1, -1, 0.5, 1e300, 1.5e-10, 12345.678):
            assert pattern.fullmatch(js_number(value))


class TestErrorMessage:
    def test_gives_the_message_of_an_error(self) -> None:
        assert error_message(TypeError("fetch failed")) == "fetch failed"
        assert error_message(KeyError("missing")) == "'missing'"
        assert error_message(ExceptionGroup("not sent", [ValueError("a")])) == (
            "not sent (1 sub-exception)"
        )

    def test_gives_the_class_name_of_an_error_that_has_no_message(self) -> None:
        assert error_message(TimeoutError()) == "TimeoutError"
        assert error_message(ValueError("")) == "ValueError"
        assert error_message(KeyboardInterrupt()) == "KeyboardInterrupt"

    @pytest.mark.parametrize(
        ("value", "text"),
        [
            ("boom", '"boom"'),
            (42, "42"),
            (None, "null"),
            ({"message": "plain object"}, '{"message":"plain object"}'),
            ([1, 2], "[1,2]"),
        ],
    )
    def test_describes_a_value_that_is_not_an_exception(self, value: object, text: str) -> None:
        assert error_message(value) == text

    def test_describes_an_error_whose_str_raises(self) -> None:
        class Hostile(Exception):
            def __str__(self) -> str:
                raise RuntimeError("str is hostile")

        assert error_message(Hostile("x")) == "Hostile('x')"

    def test_never_raises_for_an_error_whose_str_and_repr_raise(self) -> None:
        class Hostile(Exception):
            def __str__(self) -> str:
                raise RuntimeError("str is hostile")

            def __repr__(self) -> str:
                raise RuntimeError("repr is hostile")

        assert error_message(Hostile()) == "[unprintable value]"


class TestIsPlainObject:
    @pytest.mark.parametrize(
        "value",
        [
            {},
            {"a": 1},
            {"a": {"b": [1, 2]}},
            OrderedDict(a=1),
            MappingProxyType({"a": 1}),
            UserDict({"a": 1}),
        ],
    )
    def test_accepts_a_dict_and_any_other_mapping_with_string_keys(self, value: object) -> None:
        assert is_plain_object(value) is True

    @pytest.mark.parametrize(
        "value",
        [
            [],
            (),
            None,
            "text",
            b"bytes",
            1,
            {1, 2},
            Point(1),
            object(),
            lambda: None,
            {1: "a"},
            {"a": 1, 2: "b"},
            MappingProxyType({None: 1}),
        ],
    )
    def test_rejects_every_other_value_and_a_mapping_with_a_key_that_is_not_a_string(
        self, value: object
    ) -> None:
        assert is_plain_object(value) is False

    def test_accepts_what_json_loads_gives_for_an_object(self) -> None:
        import json

        assert is_plain_object(json.loads('{"a":{"b":1}}')) is True
        assert is_plain_object(json.loads("[1]")) is False

    def test_narrows_the_type_for_a_type_checker(self) -> None:
        value: object = {"a": 1}

        # mypy checks this: `value` is a `Mapping[str, Any]` in the branch.
        if is_plain_object(value):
            assert value["a"] == 1
        else:
            pytest.fail("a dict is a plain object")


class TestWholeNumber:
    @pytest.mark.parametrize(
        ("value", "number"),
        [
            (3, 3),
            (0, 0),
            (-2, -2),
            (3.0, 3),
            (60.0 * 1000, 60_000),
            (-0.0, 0),
            (1e15, 10**15),
            (10**30, 10**30),
        ],
    )
    def test_gives_an_int_for_an_int_and_for_a_float_without_a_fraction(
        self, value: float, number: int
    ) -> None:
        result = whole_number(value)

        assert result == number
        assert type(result) is int

    @pytest.mark.parametrize(
        "value",
        [
            True,
            False,
            1.5,
            math.nan,
            math.inf,
            -math.inf,
            "3",
            None,
            [1],
            3 + 0j,
            b"3",
            pytest.param(object(), id="object"),
        ],
        ids=repr,
    )
    def test_gives_none_for_every_other_value_a_bool_included(self, value: object) -> None:
        assert whole_number(value) is None


class TestCheckPaths:
    @pytest.mark.parametrize(
        "paths", [[], ["a"], ("a", "b"), [Path("a")], ["a", Path("b")]], ids=repr
    )
    def test_accepts_a_list_or_tuple_of_non_empty_strings_or_paths(self, paths: object) -> None:
        check_paths("read_runs", paths)

    @pytest.mark.parametrize(
        ("paths", "shown"),
        [
            ("results", '"results"'),
            (["a", ""], '["a",""]'),
            ([3], "[3]"),
            (None, "null"),
            (["a", None], '["a",null]'),
            ({"a": 1}, '{"a":1}'),
        ],
    )
    def test_raises_a_type_error_that_names_the_function_and_shows_the_value(
        self, paths: object, shown: str
    ) -> None:
        with pytest.raises(TypeError) as raised:
            check_paths("upload_jsonl", paths)

        assert str(raised.value) == (
            f"upload_jsonl: paths must be a list of non-empty strings or paths, got {shown}"
        )


class TestCallInThread:
    @asynctest
    async def test_does_not_block_the_loop_while_the_function_waits(self) -> None:
        released = threading.Event()
        asyncio.get_running_loop().call_later(0, released.set)

        def wait() -> bool:
            # The loop must run the callback; the wait's limit only protects a broken test.
            return released.wait(120)

        assert await call_in_thread(wait) is True

    @asynctest
    async def test_gives_the_result_of_the_function(self) -> None:
        assert await call_in_thread(lambda: 6 * 7) == 42

    @asynctest
    async def test_runs_the_function_in_a_daemon_thread_that_is_not_the_thread_of_the_loop(
        self,
    ) -> None:
        seen: list[threading.Thread] = []

        await call_in_thread(lambda: seen.append(threading.current_thread()))

        (thread,) = seen
        assert thread.ident != threading.get_ident()
        assert thread.daemon is True

    @asynctest
    async def test_raises_the_error_of_the_function_a_base_exception_included(self) -> None:
        class Stop(BaseException):
            """Like the exceptions of pytest, which are not `Exception`."""

        def fails() -> None:
            raise ValueError("bad input")

        def stops() -> None:
            raise Stop("out")

        with pytest.raises(ValueError, match="bad input"):
            await call_in_thread(fails)
        with pytest.raises(Stop):
            await call_in_thread(stops)

    @pytest.mark.parametrize("fails", [False, True], ids=["a result", "an error"])
    @asynctest
    async def test_a_late_answer_to_a_cancelled_waiter_raises_nothing_on_the_loop(
        self, *, fails: bool
    ) -> None:
        loop = asyncio.get_running_loop()
        problems: list[dict[str, Any]] = []
        loop.set_exception_handler(lambda _loop, context: problems.append(context))
        gate = threading.Event()

        def late() -> str:
            if not gate.wait(120):
                raise TimeoutError("the gate was not released")
            if fails:
                raise ValueError("late")
            return "late"

        def workers() -> set[threading.Thread]:
            return {thread for thread in threading.enumerate() if thread.name == "evalmany-worker"}

        before = workers()
        waiter = asyncio.ensure_future(call_in_thread(late))
        await asyncio.sleep(0)
        waiter.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiter
        (worker,) = workers() - before
        gate.set()
        await asyncio.to_thread(worker.join, 120)
        assert not worker.is_alive()
        # The worker posted its answer before it ended. A future that is done refuses a second
        # answer, and the loop would give the refusal to its exception handler.
        await asyncio.sleep(0)
        await asyncio.sleep(0)

        assert problems == []

    @asynctest
    async def test_turns_a_stop_iteration_into_a_runtime_error_that_keeps_it_as_the_cause(
        self,
    ) -> None:
        # A future refuses a `StopIteration`: the caller would wait for ever.
        def runs_dry() -> object:
            return next(iter(()))

        with pytest.raises(RuntimeError, match="StopIteration") as raised:
            await call_in_thread(runs_dry)

        assert isinstance(raised.value.__cause__, StopIteration)

    @asynctest
    async def test_gives_the_function_the_context_variables_of_the_caller(self) -> None:
        variable: contextvars.ContextVar[str] = contextvars.ContextVar("variable", default="unset")
        variable.set("set by the caller")

        assert await call_in_thread(variable.get) == "set by the caller"

    @asynctest
    async def test_gives_an_awaitable_result_to_the_caller_to_await(self) -> None:
        async def answer() -> int:
            return 42

        result = await call_in_thread(answer)

        assert inspect.iscoroutine(result)
        assert await result == 42

    @pytest.mark.parametrize("kind", ["coroutine", "pending future", "task", "failed future"])
    @asynctest
    async def test_leaves_the_thread_running_and_drops_its_result_when_the_waiter_is_cancelled(
        self, kind: str
    ) -> None:
        entered, release = threading.Event(), threading.Event()
        workers: list[threading.Thread] = []

        async def answer() -> int:
            return 42

        loop = asyncio.get_running_loop()
        task_cleanup = asyncio.Event()
        if kind == "coroutine":
            result: Any = answer()
        elif kind == "task":

            async def suspended() -> None:
                try:
                    await loop.create_future()
                finally:
                    await task_cleanup.wait()

            result = loop.create_task(suspended())
        else:
            result = loop.create_future()
            if kind == "failed future":
                result.set_exception(ValueError("unused result"))

        def work() -> object:
            workers.append(threading.current_thread())
            entered.set()
            if not release.wait(120):
                raise TimeoutError("the release event was not set")
            return result

        waiting = asyncio.ensure_future(call_in_thread(work))
        assert await asyncio.to_thread(entered.wait, 120)
        waiting.cancel()
        with pytest.raises(asyncio.CancelledError):
            await waiting
        assert workers[0].is_alive(), "Python cannot stop a thread: it goes on"

        try:
            release.set()
            await asyncio.to_thread(workers[0].join, 120)
            assert not workers[0].is_alive()
            # The worker posts disposal before it exits. Wait for that callback, not task cleanup.
            posted = loop.create_future()
            loop.call_soon(posted.set_result, None)
            await posted
            if kind == "coroutine":
                assert inspect.getcoroutinestate(result) == inspect.CORO_CLOSED
            elif kind == "failed future":
                assert not result._log_traceback, "the discarded exception must be retrieved"
            elif kind == "task":
                assert result.cancelling()
                task_cleanup.set()
                with pytest.raises(asyncio.CancelledError):
                    await result
            else:
                assert result.cancelled()
        finally:
            task_cleanup.set()
            if kind == "coroutine":
                result.close()
            elif not result.done():
                result.cancel()
                await asyncio.gather(result, return_exceptions=True)
            elif not result.cancelled():
                result.exception()

    @asynctest
    async def test_discards_posted_result_if_the_waiter_cancels_before_resume(self) -> None:
        loop = asyncio.get_running_loop()

        async def answer() -> int:
            return 42

        result = answer()

        def submit(work: Callable[[], None]) -> None:
            work()
            # Run after delivery but before the waiter, which delivery will schedule.
            loop.call_soon(waiting.cancel, "no longer needed")

        waiting = loop.create_task(_call_in_worker(lambda: result, submit))
        try:
            with pytest.raises(asyncio.CancelledError, match="no longer needed"):
                _ = await waiting
            assert inspect.getcoroutinestate(result) == inspect.CORO_CLOSED
        finally:
            result.close()

    def test_does_not_raise_in_the_thread_when_the_loop_is_closed_by_the_time_it_ends(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        failures: list[object] = []
        monkeypatch.setattr(threading, "excepthook", failures.append)
        entered, release = threading.Event(), threading.Event()
        workers: list[threading.Thread] = []

        async def answer() -> int:
            return 1

        result = answer()

        def work() -> object:
            workers.append(threading.current_thread())
            entered.set()
            if not release.wait(120):
                raise TimeoutError("the release event was not set")
            return result

        async def abandon() -> None:
            waiting = asyncio.ensure_future(call_in_thread(work))
            assert await asyncio.to_thread(entered.wait, 120)
            waiting.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await waiting

        asyncio.run(abandon())  # The loop is closed when this returns.
        release.set()
        workers[0].join(120)

        try:
            assert not workers[0].is_alive()
            assert failures == []
            assert inspect.getcoroutinestate(result) == inspect.CORO_CLOSED
        finally:
            result.close()
