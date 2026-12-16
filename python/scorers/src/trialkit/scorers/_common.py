"""Shared picker and option rules for the deterministic scorers."""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from typing import Any, TypeVar

from trialkit.core import EvalCase, Span, ToolCall, is_infrastructure_error
from trialkit.core import tool_calls_of as recorded_tool_calls
from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value, error_message

T = TypeVar("T")

# ECMAScript whitespace, the set of JavaScript's `trim`: U+FEFF included, U+0085 and
# U+001C-U+001F excluded. Every scorer that splits or collapses text uses this set, in both
# languages.
ECMA_WHITESPACE: frozenset[str] = frozenset(
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def recorded_calls(name: str, spans: Sequence[Span]) -> list[ToolCall]:
    """The tool calls that the spans record.

    A tool operation without a name is invalid evidence, not a wrong answer, so it is misuse: the
    trial ends in `error`, not in `fail`. Calls that a task returns are checked by the scorer, and
    a bad one fails.
    """
    calls = recorded_tool_calls(spans)
    for index, call in enumerate(calls, 1):
        tool_name = call["name"]
        if tool_name is None or tool_name == "":
            raise misuse(
                TypeError(
                    f"{name}: call {index} must have a name that is not empty, "
                    f"got {describe_value(tool_name)}"
                )
            )
    return calls


class _Unset:
    """The default of `expected` and of other options that the caller may leave out."""

    __slots__ = ()

    def __repr__(self) -> str:
        # `help()` and `inspect.signature` show the default: a fixed text, not an address.
        return "UNSET"


UNSET: Any = _Unset()


def expected_from(
    name: str, option: Any, check: Callable[[Any], T]
) -> Callable[[EvalCase[Any, Any]], T]:
    if option is not UNSET and not callable(option):
        fixed = check(option)
        return lambda _case: fixed

    def wanted(case: EvalCase[Any, Any]) -> T:
        value = case.expected
        if value is None:
            raise misuse(TypeError(f"{name}: case {case.id} has no expected value"))
        if callable(option):
            try:
                value = option(value)
            except Exception as error:
                if is_infrastructure_error(error):
                    raise
                raise misuse(
                    TypeError(
                        f"{name}: expected picker failed for case {case.id}: "
                        f"{error_message(error)}; return a reference value"
                    )
                ) from error
            if value is None:
                raise misuse(
                    TypeError(f"{name}: expected picker returned no value for case {case.id}")
                )
        try:
            return check(value)
        except Exception as error:
            if is_infrastructure_error(error):
                raise
            # Keep the TypeError/ValueError distinction without branding the original exception.
            error_type = ValueError if isinstance(error, ValueError) else TypeError
            raise misuse(error_type(error_message(error))) from error

    return wanted


def pick(value: Any, picker: Callable[[Any], Any] | None) -> Any:
    return picker(value) if picker is not None else value


def string(name: str, label: str, value: Any) -> str:
    if not isinstance(value, str):
        raise TypeError(f"{name}: {label} must be a string, got {describe_value(value)}")
    return value


def finite(name: str, label: str, value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise TypeError(f"{name}: {label} must be a finite number, got {describe_value(value)}")
    try:
        valid = math.isfinite(value)
    except OverflowError:
        valid = False
    if not valid:
        raise TypeError(f"{name}: {label} must be a finite number, got {describe_value(value)}")
    return float(value)


def check_name(who: str, name: Any) -> None:
    """Raise a TypeError unless `name` is a string with a character that is not whitespace."""
    if not isinstance(name, str) or not name.strip("".join(ECMA_WHITESPACE)):
        raise TypeError(f"{who}: name must be a nonblank string, got {describe_value(name)}")


def check_integer(name: str, option: str, value: int | float | None, minimum: int) -> int | None:
    """Return an option that is set as an integer of `minimum` or more; None stays None."""
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise TypeError(f"{name}: {option} must be a finite number, got {describe_value(value)}")
    try:
        valid = math.isfinite(value)
    except OverflowError:
        valid = False
    if not valid or value < minimum or value != int(value):
        raise ValueError(
            f"{name}: {option} must be a finite integer of {minimum} or more, "
            f"got {describe_value(value)}"
        )
    return int(value)


def unit(name: str, option: str, value: Any) -> None:
    if isinstance(value, bool) or not isinstance(value, int | float) or not 0 <= value <= 1:
        raise ValueError(f"{name}: {option} must be from 0 to 1, got {describe_value(value)}")


def sum_similarities(values: list[float], start: int = 0) -> float:
    """Kahan summation of non-negative scores in their evaluation order."""
    total = 0.0
    error = 0.0
    for index in range(start, len(values)):
        corrected = values[index] - error
        next_total = total + corrected
        error = next_total - total - corrected
        total = next_total
    return total


def meets_similarity_threshold(
    value: float, threshold: float, *, allowance: float | None = None
) -> bool:
    """Interior thresholds allow binary64 roundoff, not a change to the score value."""
    if value >= threshold:
        return True
    gap = threshold * 1e-15 if allowance is None else allowance
    return value > 0 and threshold < 1 and threshold - value <= gap
