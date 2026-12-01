"""Exact, substring, regular-expression and edit-distance scorers."""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any, Literal

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.adapter import misuse
from trialkit.core.internal import js_number
from trialkit.core.util import describe_value, is_plain_object, to_fixed, trim_text

from ._common import UNSET, expected_from, finite, pick, string, unit


def _same(a: Any, b: Any, *, trim: bool, ignore_case: bool, name: str) -> bool:
    # The stack pops the last item first, so children go on it in reverse: the first member in the
    # order of the text is read first, and a difference there ends the comparison.
    pending = [(a, b, 0)]
    while pending:
        left, right, depth = pending.pop()
        if isinstance(left, str) and isinstance(right, str):
            left = trim_text(left) if trim else left
            right = trim_text(right) if trim else right
            if (left.lower() if ignore_case else left) != (right.lower() if ignore_case else right):
                return False
        elif isinstance(left, list | tuple) and isinstance(right, list | tuple):
            _depth(name, depth)
            if len(left) != len(right):
                return False
            pairs = zip(reversed(left), reversed(right), strict=True)
            pending.extend((x, y, depth + 1) for x, y in pairs)
        elif is_plain_object(left) and is_plain_object(right):
            _depth(name, depth)
            if left.keys() != right.keys():
                return False
            pending.extend((left[key], right[key], depth + 1) for key in reversed(list(left)))
        elif not _same_atom(left, right, name):
            return False
    return True


def _depth(name: str, depth: int) -> None:
    if depth >= 500:
        raise ValueError(f"{name}: exact compares at most 500 levels")


def _same_atom(a: Any, b: Any, name: str) -> bool:
    if not isinstance(b, bool) and isinstance(b, int | float):
        try:
            b = finite(name, "expected", b)
        except TypeError as error:
            raise misuse(TypeError(f"{error}; use a finite JSON number")) from error
    if not isinstance(a, bool) and isinstance(a, int | float):
        a = finite(name, "output", a)
    for value in (a, b):
        if not (
            value is None
            or isinstance(value, str | int | float | bool | list | tuple)
            or is_plain_object(value)
        ):
            raise TypeError(f"{name}: exact compares plain JSON values, got {type(value).__name__}")
    if isinstance(a, bool) != isinstance(b, bool):
        return False
    # Containers of different kinds cannot match. Do not invoke recursive list/dict equality.
    if isinstance(a, list | tuple | dict) or isinstance(b, list | tuple | dict):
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
    """Compare JSON values, with at most 500 container levels.

    `trim=False` and `ignore_case=False` affect string values, not keys.
    Trimming uses ECMAScript whitespace. `output` defaults to the task output; `expected`
    defaults to the case reference. An explicit `expected=None` means JSON null.
    """
    for option, value in (("ignore_case", ignore_case), ("trim", trim)):
        if not isinstance(value, bool):
            raise TypeError(
                f"{name}: {option} must be a boolean, got {describe_value(value)}; "
                "pass a boolean, not a string or container"
            )
    wanted = expected_from(name, expected, lambda value: value)

    @scorer(name=name, version="5")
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
    mode: Literal["all", "any"] = "all",
    ignore_case: bool = False,
    output: Callable[[Any], Any] | None = None,
) -> Scorer[Any, Any, Any]:
    """Find a non-empty expected string or list of non-empty strings in the output.

    Default mode `all` scores the fraction found and passes when all occur.
    Mode `any` scores 1 when any occurs, else 0. `ignore_case` defaults to `False`.
    """
    if not isinstance(ignore_case, bool):
        raise TypeError(
            f"{name}: ignore_case must be a boolean, got {describe_value(ignore_case)}; "
            "pass a boolean, not a string or container"
        )
    if mode not in ("all", "any"):
        raise TypeError(f'{name}: mode must be "all" or "any", got {describe_value(mode)}')
    wanted = expected_from(name, expected, lambda value: _needles(name, value))

    @scorer(name=name, version="4")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        needles = wanted(case)
        text = string(name, "output", pick(raw, output))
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
    r"""Pass when a compiled string pattern matches anywhere in the selected output.

    The scorer does not trim. Use `\A(?:pattern)\Z` for a whole-string match.
    Python character classes are Unicode-aware unless `re.ASCII` is set.
    """
    if not isinstance(pattern, re.Pattern) or not isinstance(pattern.pattern, str):
        raise TypeError(
            f"{name}: pattern must be a compiled regular expression, got {describe_value(pattern)}"
        )

    flags = "".join(
        flag for flag, bit in (("i", re.I), ("m", re.M), ("s", re.S)) if pattern.flags & bit
    )
    source = pattern.pattern or "(?:)"
    for character, escape in (
        ("/", r"\/"),
        ("\n", r"\n"),
        ("\r", r"\r"),
        ("\u2028", r"\u2028"),
        ("\u2029", r"\u2029"),
    ):
        source = source.replace(character, escape)

    @scorer(name=name, version="2")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        text = string(name, "output", pick(raw, output))
        passed = pattern.search(text) is not None
        status = "matched" if passed else "no match"
        reason = f"expected a match for /{source}/{flags}, got {describe_value(text)}: {status}"
        return ScoreValue(int(passed), passed, reason)

    return compare


def _distance(a: str, b: str) -> int:
    """Myers' bit-parallel Levenshtein algorithm over Python integer bit vectors."""
    if len(a) > len(b):
        a, b = b, a
    if not a:
        return len(b)
    masks: dict[str, int] = {}
    for index, character in enumerate(a):
        masks[character] = masks.get(character, 0) | (1 << index)
    positive = (1 << len(a)) - 1
    negative = 0
    last = 1 << (len(a) - 1)
    distance = len(a)
    for character in b:
        equal = masks.get(character, 0)
        different = equal | negative
        horizontal = (((equal & positive) + positive) ^ positive) | equal
        plus = negative | ~(horizontal | positive)
        minus = positive & horizontal
        if plus & last:
            distance += 1
        elif minus & last:
            distance -= 1
        plus = (plus << 1) | 1
        positive = (minus << 1) | ~(different | plus)
        negative = plus & different
    return distance


def edit_distance(
    *,
    name: str = "edit-distance",
    threshold: float = 0.8,
    ignore_case: bool = False,
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    """Score `1 - Levenshtein distance / longest length` over code points.

    Two empty strings score 1. Pass at `threshold` or above; default: 0.8.
    After optional lowercasing, strings are limited to 10,000 code points.
    `ignore_case` defaults to `False`.
    """
    if not isinstance(ignore_case, bool):
        raise TypeError(
            f"{name}: ignore_case must be a boolean, got {describe_value(ignore_case)}; "
            "pass a boolean, not a string or container"
        )
    unit(name, "threshold", threshold)

    def check(value: Any) -> tuple[str, str]:
        text = string(name, "expected", value)
        folded = text.lower() if ignore_case else text
        if len(folded) > 10_000:
            raise ValueError(
                f"{name}: expected must have at most 10000 code points after lowercasing, "
                f"got {len(folded)}; shorten expected"
            )
        return text, folded

    wanted = expected_from(name, expected, check)

    @scorer(name=name, version="4")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        want, b = wanted(case)
        actual = string(name, "output", pick(raw, output))
        a = actual.lower() if ignore_case else actual
        longest = max(len(a), len(b))
        if longest > 10_000:
            raise ValueError(
                f"{name}: a string can have at most 10000 code points, "
                f"got {len(a)} (output) and {len(b)} (expected)"
            )
        distance = _distance(a, b)
        value = 1 - distance / longest if longest else 1
        passed = value >= threshold
        displayed = to_fixed(value, 3) if passed else js_number(value)
        reason = (
            f"expected {describe_value(want)} (similarity at least {js_number(threshold)}), "
            f"got {describe_value(actual)}; similarity {displayed}, distance {distance}"
        )
        return ScoreValue(value, passed, reason)

    return compare
