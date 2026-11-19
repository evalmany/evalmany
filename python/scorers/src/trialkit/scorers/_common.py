"""Shared picker and option rules for the deterministic scorers."""

from __future__ import annotations

import math
from collections.abc import Callable
from typing import Any, TypeVar

from trialkit.core import EvalCase
from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value

T = TypeVar("T")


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
        if value is not None and callable(option):
            value = option(value)
        if value is None:
            raise misuse(TypeError(f"{name}: case {case.id} has no expected value"))
        try:
            return check(value)
        except (TypeError, ValueError) as error:
            raise misuse(error) from None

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


def unit(name: str, option: str, value: Any) -> None:
    if isinstance(value, bool) or not isinstance(value, int | float) or not 0 <= value <= 1:
        raise ValueError(f"{name}: {option} must be from 0 to 1, got {describe_value(value)}")


def fixed_three(value: float) -> str:
    """ECMAScript toFixed(3) for a nonnegative score, including exact binary ties."""
    numerator, denominator = float(value).as_integer_ratio()
    rounded = (2 * numerator * 1000 + denominator) // (2 * denominator)
    return f"{rounded // 1000}.{rounded % 1000:03d}"
