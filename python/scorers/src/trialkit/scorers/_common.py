"""Shared picker and option rules for the deterministic scorers."""

from __future__ import annotations

import math
from collections.abc import Callable
from typing import Any, TypeVar

from trialkit.core import EvalCase
from trialkit.core.errors import misuse
from trialkit.core.util import describe_value

T = TypeVar("T")
UNSET = object()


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
    return value


def unit(name: str, option: str, value: Any) -> None:
    if isinstance(value, bool) or not isinstance(value, int | float) or not 0 <= value <= 1:
        raise ValueError(f"{name}: {option} must be from 0 to 1, got {describe_value(value)}")
