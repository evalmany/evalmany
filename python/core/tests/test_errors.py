"""Tests of the errors and of the helpers that describe values and errors."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any

import pytest

from trialkit.core import InfrastructureError, is_infrastructure_error
from trialkit.core.errors import SkipSignal, to_error_info
from trialkit.core.util import describe_value, js_number


class TestInfrastructureError:
    def test_is_an_exception_with_the_brand(self) -> None:
        error = InfrastructureError("judge returned 503")
        assert isinstance(error, Exception)
        assert is_infrastructure_error(error)
        assert error.trialkit == "infrastructure"
        assert str(error) == "judge returned 503"

    def test_keeps_the_cause(self) -> None:
        try:
            try:
                raise OSError("connection reset")
            except OSError as cause:
                raise InfrastructureError("judge unreachable") from cause
        except InfrastructureError as error:
            info = to_error_info(error)
        assert info.name == "InfrastructureError"
        assert info.cause is not None
        assert (info.cause.name, info.cause.message) == ("OSError", "connection reset")

    def test_checks_the_brand_not_the_class(self) -> None:
        class Foreign(Exception):
            trialkit = "infrastructure"

        class Branded(Exception):
            trialkit = "skip"

        assert is_infrastructure_error(Foreign("from another package"))
        assert not is_infrastructure_error(Branded("not infrastructure"))
        assert not is_infrastructure_error(ValueError("plain"))

    @pytest.mark.parametrize(
        "value", [None, "infrastructure", 3, {"trialkit": "infrastructure"}, object()]
    )
    def test_is_false_for_a_value_that_has_no_brand(self, value: object) -> None:
        assert is_infrastructure_error(value) is False

    def test_is_false_and_does_not_raise_for_an_object_that_raises_on_access(self) -> None:
        class Hostile:
            def __getattr__(self, name: str) -> Any:
                raise RuntimeError("trap")

        assert is_infrastructure_error(Hostile()) is False


class TestToErrorInfo:
    def test_describes_the_name_message_and_traceback(self) -> None:
        try:
            raise ValueError("bad input")
        except ValueError as error:
            info = to_error_info(error)
        assert (info.name, info.message) == ("ValueError", "bad input")
        assert info.stack is not None
        assert "Traceback (most recent call last)" in info.stack
        assert info.stack.rstrip().endswith("ValueError: bad input")
        assert info.cause is None

    def test_describes_an_error_that_was_never_raised(self) -> None:
        info = to_error_info(KeyError("missing"))
        assert (info.name, info.message) == ("KeyError", "'missing'")
        assert info.stack == "KeyError: 'missing'\n"

    def test_records_the_cause_chain_up_to_three_levels(self) -> None:
        error: BaseException = ValueError("level 5")
        for level in (4, 3, 2, 1, 0):
            outer = ValueError(f"level {level}")
            outer.__cause__ = error
            error = outer
        info = to_error_info(error)
        messages = []
        while info is not None:
            messages.append(info.message)
            info = info.cause  # type: ignore[assignment]
        assert messages == ["level 0", "level 1", "level 2", "level 3"]

    def test_does_not_loop_on_a_cause_cycle(self) -> None:
        one, two = ValueError("one"), ValueError("two")
        one.__cause__, two.__cause__ = two, one
        info = to_error_info(one)
        assert info.cause is not None
        assert info.cause.cause is not None

    def test_does_not_raise_for_an_error_whose_str_raises(self) -> None:
        class Hostile(Exception):
            def __str__(self) -> str:
                raise RuntimeError("str is hostile")

        info = to_error_info(Hostile("x"))
        assert info.name == "Hostile"
        assert info.message == "Hostile('x')"

    def test_does_not_raise_for_an_error_whose_str_and_repr_raise(self) -> None:
        class Hostile(Exception):
            def __str__(self) -> str:
                raise RuntimeError("str is hostile")

            def __repr__(self) -> str:
                raise RuntimeError("repr is hostile")

        assert to_error_info(Hostile()).message == "[unprintable value]"

    def test_keeps_an_empty_message(self) -> None:
        assert to_error_info(ValueError()).message == ""

    def test_the_skip_signal_is_not_an_exception(self) -> None:
        signal = SkipSignal("login failed")
        assert not isinstance(signal, Exception)
        assert signal.reason == "login failed"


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
        import decimal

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
        ],
    )
    def test_prints_a_number_as_ecmascript_does(self, value: float, text: str) -> None:
        assert js_number(value) == text

    def test_the_text_of_a_number_matches_the_pattern_of_a_json_number(self) -> None:
        pattern = re.compile(r"-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?")
        for value in (1, -1, 0.5, 1e300, 1.5e-10, 12345.678):
            assert pattern.fullmatch(js_number(value))
