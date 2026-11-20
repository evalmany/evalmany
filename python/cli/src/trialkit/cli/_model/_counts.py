"""Safe, exact count arithmetic shared by the CLI reader and models."""

from __future__ import annotations

import math
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from typing import TypeGuard

from trialkit.core.internal import js_number

MAX_SAFE_COUNT = 9_007_199_254_740_991


class UnsafeCountError(Exception):
    """A count or count sum is not exactly representable in binary64."""

    def __init__(self, what: str, values: tuple[int | float, ...]) -> None:
        self.context: str | None = None
        self.what = what
        self.values = values
        operands = " + ".join(js_number(value) for value in values)
        super().__init__(f"{what} exceeds 2^53 - 1: {operands}")


def safe_count(value: object) -> TypeGuard[int | float]:
    """True for a non-negative safe integer, including an integral float but not a bool."""
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    if isinstance(value, float) and (not math.isfinite(value) or not value.is_integer()):
        return False
    return 0 <= value <= MAX_SAFE_COUNT


def add_counts(what: str, *values: int | float) -> int:
    """Add counts exactly or raise with the name and all operands."""
    total = 0
    for value in values:
        if not safe_count(value) or value > MAX_SAFE_COUNT - total:
            raise UnsafeCountError(what, values)
        total += int(value)
    return total


def sum_counts(what: str, values: Iterable[int | float]) -> int:
    """Add counts one at a time, so an overflow names the total so far and the count that crossed
    the limit."""
    total = 0
    for value in values:
        total = add_counts(what, total, value)
    return total


@contextmanager
def in_context(context: str) -> Iterator[None]:
    """Run the block. An `UnsafeCountError` without a context gets `context`, the run or the
    series."""
    try:
        yield
    except UnsafeCountError as error:
        if error.context is None:
            error.context = context
        raise
