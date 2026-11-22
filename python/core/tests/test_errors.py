"""Tests of the errors: the infrastructure brand, the skip signal and error descriptions."""

from __future__ import annotations

from typing import Any

import pytest

from trialkit.core import InfrastructureError, is_infrastructure_error
from trialkit.core._errors import SkipSignal, to_error_info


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

    def test_records_unsuppressed_context_with_each_errors_own_traceback(self) -> None:
        def inner() -> None:
            raise ValueError("inner-marker")

        def outer() -> None:
            try:
                inner()
            except ValueError:
                raise RuntimeError("outer-marker")  # noqa: B904 - exercise implicit context

        try:
            outer()
        except RuntimeError as error:
            info = to_error_info(error)
        assert info.cause is not None
        assert (info.cause.name, info.cause.message) == ("ValueError", "inner-marker")
        assert "in outer" in (info.stack or "")
        assert "in inner" not in (info.stack or "")
        assert "ValueError: inner-marker" not in (info.stack or "")
        assert "in inner" in (info.cause.stack or "")
        assert "RuntimeError: outer-marker" not in (info.cause.stack or "")

    def test_omits_suppressed_context(self) -> None:
        try:
            try:
                raise ValueError("hidden")
            except ValueError:
                raise RuntimeError("outer") from None
        except RuntimeError as error:
            info = to_error_info(error)
        assert info.cause is None
        assert "ValueError: hidden" not in (info.stack or "")

    def test_explicit_cause_takes_precedence_over_context(self) -> None:
        error = RuntimeError("outer")
        error.__context__ = ValueError("implicit")
        error.__cause__ = KeyError("explicit")
        error.__suppress_context__ = False
        info = to_error_info(error)
        assert info.cause is not None
        assert info.cause.name == "KeyError"
        assert info.cause.message == "'explicit'"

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
