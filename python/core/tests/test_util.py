"""Tests of `trialkit.core.util`, the helpers for trialkit packages and custom scorers.

They mirror `packages/core/test/util.test.ts`. The fixtures of canonical JSON in `spec/` are shared
with the TypeScript tests.
"""

from __future__ import annotations

import decimal
import hashlib
import math
import re
from collections import OrderedDict, UserDict
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, TypedDict

import pytest

import trialkit.core
from python.core.tests.support import read_spec
from trialkit.core import util
from trialkit.core.util import (
    canonical_json,
    describe_value,
    error_message,
    is_plain_object,
    js_number,
    sha256_hex,
)


class TestModule:
    def test_exports_the_documented_helpers_and_nothing_else(self) -> None:
        assert sorted(util.__all__) == [
            "canonical_json",
            "describe_value",
            "error_message",
            "is_plain_object",
            "js_number",
            "sha256_hex",
        ]
        for name in util.__all__:
            assert callable(getattr(util, name))
            assert getattr(util, name).__doc__, f"{name} has no documentation"

    def test_is_not_exported_by_the_root_of_the_package(self) -> None:
        # The root has the API of core. The helpers are in the submodule, as in TypeScript.
        for name in util.__all__:
            assert name not in trialkit.core.__all__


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

    @pytest.mark.parametrize("text", _CANONICAL["invalid"])
    def test_rejects_lone_surrogates(self, text: str) -> None:
        with pytest.raises(TypeError, match="lone surrogate"):
            canonical_json(text)
        with pytest.raises(TypeError, match="lone surrogate"):
            canonical_json({text: 1})

    @pytest.mark.parametrize("value", [float("nan"), object(), b"ab", {1, 2}, {1: "a"}, 10**400])
    def test_rejects_values_that_are_not_json_values(self, value: object) -> None:
        with pytest.raises(TypeError, match="canonical_json"):
            canonical_json(value)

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

    def test_does_not_raise_for_an_object_that_raises_on_repr(self) -> None:
        class Hostile:
            def __repr__(self) -> str:
                raise RuntimeError("repr is hostile")

        assert describe_value(Hostile()) == "[unprintable value]"
        assert describe_value([Hostile()]) == "[unprintable value]"

    def test_does_not_raise_for_an_integer_that_is_too_long_to_print(self) -> None:
        assert isinstance(describe_value(10**5000), str)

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
            lambda: {},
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
