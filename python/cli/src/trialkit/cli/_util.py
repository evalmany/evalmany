"""Small helpers that the commands share: the display order of names, and the rules of JavaScript
that the output copies (`Math.round`, the order of the keys of an object, the length of a text in
UTF-16 units, a sum from left to right).

The TypeScript command line sorts and measures like this, so the two print the same bytes
(`spec/cli.md`).
"""

from __future__ import annotations

import functools
import math
import struct
from collections.abc import Callable, Iterable, Mapping
from typing import Any, TypeVar

from trialkit.cli._time import parse_time
from trialkit.core.internal import javascript_items

# What the reports write for a label or a value that is missing.
MISSING = "-"
# What the reports write between the values of a series name: `gpt-5.2 · low`.
SEPARATOR = " · "

_T = TypeVar("_T")
_ZERO = 0x30


@functools.lru_cache(maxsize=4096)
def _units(text: str) -> tuple[int, ...]:
    """The UTF-16 code units of the text. A lone surrogate is the unit that it is."""
    data = text.encode("utf-16-le", "surrogatepass")
    return struct.unpack(f"<{len(data) // 2}H", data)


def utf16_length(text: str) -> int:
    """The length of the text in UTF-16 code units, as `text.length` is in JavaScript."""
    return len(_units(text))


def compare_names(a: str, b: str) -> int:
    """Orders names by ASCII digit runs, then UTF-16 code units, without locale collation.

    The digit runs compare by value (`case-2` before `case-10`), whatever their length is. Equal
    runs that differ in their leading zeros go on. The original strings break a tie by UTF-16 code
    units. Returns a negative number, zero or a positive number.
    """
    left_units, right_units = _units(a), _units(b)
    left = right = 0
    while left < len(left_units) and right < len(right_units):
        left_unit, right_unit = left_units[left], right_units[right]
        if _is_digit(left_unit) and _is_digit(right_unit):
            left_end = _digit_end(left_units, left)
            right_end = _digit_end(right_units, right)
            order = _compare_digits(left_units[left:left_end], right_units[right:right_end])
            if order != 0:
                return order
            left, right = left_end, right_end
        else:
            if left_unit != right_unit:
                return left_unit - right_unit
            left += 1
            right += 1
    if left < len(left_units):
        return 1
    if right < len(right_units):
        return -1
    return (left_units > right_units) - (left_units < right_units)


names_order = functools.cmp_to_key(compare_names)


def _is_digit(unit: int) -> bool:
    return 0x30 <= unit <= 0x39


def _digit_end(units: tuple[int, ...], start: int) -> int:
    end = start
    while end < len(units) and _is_digit(units[end]):
        end += 1
    return end


def _compare_digits(a: tuple[int, ...], b: tuple[int, ...]) -> int:
    """Compares the integer values of two digit runs without converting them to numbers."""
    a, b = _without_zeros(a), _without_zeros(b)
    if len(a) != len(b):
        return len(a) - len(b)
    return (a > b) - (a < b)


def _without_zeros(digits: tuple[int, ...]) -> tuple[int, ...]:
    start = 0
    while start < len(digits) and digits[start] == _ZERO:
        start += 1
    return digits[start:]


def by_start_time(a: Mapping[str, Any], b: Mapping[str, Any]) -> int:
    """Orders runs by start time, oldest first. Two runs that started at the same time order by
    id."""
    first, second = parse_time(a["time"]), parse_time(b["time"])
    assert first is not None
    assert second is not None
    return (first - second) or compare_names(a["runId"], b["runId"])


start_order: Callable[[Any], Any] = functools.cmp_to_key(by_start_time)


def label(labels: Mapping[str, str], name: str) -> str | None:
    """The value of a label, or `None`."""
    return labels.get(name)


def js_round(value: float) -> int:
    """`Math.round`: halves go up (toward +Infinity), `Math.round(-2.5)` is `-2`."""
    floor = math.floor(value)
    return floor + 1 if value - floor >= 0.5 else floor


def total(values: Iterable[float]) -> float:
    """The sum of the values, added from left to right as `reduce` adds them.

    The built-in `sum` adds floats with compensation from Python 3.12, and gives other bits.
    """
    result: float = 0
    for value in values:
        result += value
    return result


def square(value: float) -> float:
    """The square of the value, as `x * x`: the result that `x ** 2` has in JavaScript."""
    return value * value


def js_items(mapping: Mapping[str, Any]) -> list[tuple[str, Any]]:
    """The members of a mapping in the order of the entries of a JavaScript object.

    JavaScript lists the keys that are array indexes first, in numeric order, and then the others
    in the order that they were added.
    """
    return javascript_items(mapping)
