"""Exact, substring, regular-expression and edit-distance scorers."""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.util import describe_value, is_plain_object

from ._common import UNSET, expected_from, pick, string, unit

# ECMAScript String.trim: Python str.strip also removes U+0085 and U+001C-U+001F,
# but does not remove U+FEFF.
_TRIM = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
_TRIM += "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def _same(a: Any, b: Any, *, trim: bool, ignore_case: bool, name: str) -> bool:
    if isinstance(a, str) and isinstance(b, str):
        left = a.strip(_TRIM) if trim else a
        right = b.strip(_TRIM) if trim else b
        return left.lower() == right.lower() if ignore_case else left == right
    if isinstance(a, list | tuple) and isinstance(b, list | tuple):
        return len(a) == len(b) and all(
            _same(x, y, trim=trim, ignore_case=ignore_case, name=name)
            for x, y in zip(a, b, strict=True)
        )
    if is_plain_object(a) and is_plain_object(b):
        return a.keys() == b.keys() and all(
            _same(a[key], b[key], trim=trim, ignore_case=ignore_case, name=name) for key in a
        )
    for value in (a, b):
        if not (
            value is None
            or isinstance(value, str | int | float | bool | list | tuple)
            or is_plain_object(value)
        ):
            raise TypeError(f"{name}: exact compares plain JSON values, got {type(value).__name__}")
    if isinstance(a, bool) != isinstance(b, bool):
        return False
    return bool(a == b)


def exact(
    *,
    name: str = "exact",
    ignore_case: bool = False,
    trim: bool = False,
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    wanted = expected_from(name, expected, lambda value: value)

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        actual, want = pick(raw, output), wanted(case)
        passed = _same(actual, want, trim=trim, ignore_case=ignore_case, name=name)
        reason = f"expected {describe_value(want)}, got {describe_value(actual)}"
        return ScoreValue(int(passed), passed, reason)

    return compare


def _needles(name: str, value: Any) -> list[str]:
    items = [value] if isinstance(value, str) else value
    if (
        not isinstance(items, list | tuple)
        or not items
        or not all(isinstance(item, str) and item for item in items)
    ):
        raise TypeError(
            f"{name}: expected must be a non-empty string or a non-empty array "
            f"of non-empty strings, got {describe_value(value)}"
        )
    return list(items)


def includes(
    *,
    name: str = "includes",
    expected: Any = UNSET,
    mode: str = "all",
    ignore_case: bool = False,
    output: Callable[[Any], Any] | None = None,
) -> Scorer[Any, Any, Any]:
    if mode not in ("all", "any"):
        raise TypeError(f'{name}: mode must be "all" or "any", got {describe_value(mode)}')
    wanted = expected_from(name, expected, lambda value: _needles(name, value))

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        text = string(name, "output", pick(raw, output))
        needles = wanted(case)
        haystack = text.lower() if ignore_case else text
        found = [word for word in needles if (word.lower() if ignore_case else word) in haystack]
        passed = len(found) == len(needles) if mode == "all" else bool(found)
        value = len(found) / len(needles) if mode == "all" else int(passed)
        quantifier = "all of" if mode == "all" else "any of"
        reason = (
            f"expected {quantifier} {describe_value(needles)} in {describe_value(text)}; "
            f"found {describe_value(found)}"
        )
        return ScoreValue(value, passed, reason)

    return compare


def regex(
    *, pattern: re.Pattern[str], name: str = "regex", output: Callable[[Any], Any] | None = None
) -> Scorer[Any, Any, Any]:
    if not isinstance(pattern, re.Pattern) or not isinstance(pattern.pattern, str):
        raise TypeError(
            f"{name}: pattern must be a compiled regular expression, got {describe_value(pattern)}"
        )

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        text = string(name, "output", pick(raw, output))
        passed = pattern.search(text) is not None
        status = "matched" if passed else "no match"
        reason = f"expected a match for /{pattern.pattern}/, got {describe_value(text)}: {status}"
        return ScoreValue(int(passed), passed, reason)

    return compare


def _distance(a: str, b: str) -> int:
    if len(a) < len(b):
        a, b = b, a
    previous = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        row = [i]
        for j, cb in enumerate(b, 1):
            row.append(min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + (ca != cb)))
        previous = row
    return previous[-1]


def edit_distance(
    *,
    name: str = "edit-distance",
    threshold: float = 0.8,
    ignore_case: bool = False,
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    unit(name, "threshold", threshold)
    wanted = expected_from(name, expected, lambda value: string(name, "expected", value))

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        actual = string(name, "output", pick(raw, output))
        want = wanted(case)
        a, b = (actual.lower(), want.lower()) if ignore_case else (actual, want)
        longest = max(len(a), len(b))
        if longest > 10_000:
            raise ValueError(
                f"{name}: a string can have at most 10000 code points, "
                f"got {len(a)} (output) and {len(b)} (expected)"
            )
        distance = _distance(a, b)
        value = 1 - distance / longest if longest else 1
        reason = (
            f"expected {describe_value(want)} (similarity at least {threshold:g}), "
            f"got {describe_value(actual)}; similarity {value:.3f}, distance {distance}"
        )
        return ScoreValue(value, value >= threshold, reason)

    return compare
