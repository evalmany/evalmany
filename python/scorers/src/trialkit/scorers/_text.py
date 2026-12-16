"""Exact, substring, regular-expression and edit-distance scorers."""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from trialkit.core import (
    EvalCase,
    Scorer,
    ScoreValue,
    TrialContext,
    is_infrastructure_error,
    scorer,
)
from trialkit.core.adapter import misuse
from trialkit.core.internal import is_well_formed, js_number, utf16_order
from trialkit.core.util import describe_value, error_message, to_fixed, trim_text

from ._common import UNSET, check_name, expected_from, finite, pick, string, unit
from ._lowercase import lowercase

_Members = list[str] | range


@dataclass(slots=True)
class _Cursor:
    want: Any
    actual: Any
    members: _Members
    next: int = 0


def _check_reference_text(value: str, name: str) -> None:
    if not is_well_formed(value):
        raise TypeError(f"{name}: expected contains a lone surrogate; use valid Unicode")


def _node(name: str, side: str, value: Any) -> tuple[Any, _Members | None]:
    """Check the reached node and return its shape without reading its members."""
    if side == "expected" and not any(
        type(value) is builtin for builtin in (type(None), str, bool, int, float, list, tuple, dict)
    ):
        raise TypeError(f"{name}: exact compares plain JSON values, got {type(value).__name__}")
    if isinstance(value, str):
        if side == "expected":
            _check_reference_text(value, name)
        return value, None
    if value is None or isinstance(value, bool):
        return value, None
    if isinstance(value, int | float):
        try:
            return finite(name, side, value), None
        except TypeError as error:
            if side == "output":
                raise
            raise TypeError(f"{error}; use a finite JSON number") from error
    if isinstance(value, list | tuple):
        return value, range(len(value))
    if isinstance(value, Mapping):
        keys = list(value)
        if all(type(key) is str if side == "expected" else isinstance(key, str) for key in keys):
            return value, keys
    raise TypeError(f"{name}: exact compares plain JSON values, got {type(value).__name__}")


def _describe_node(value: Any, members: _Members | None) -> str:
    if members is None:
        return describe_value(value)
    if isinstance(members, range):
        return f"array (items: {len(members)})"
    return f"object (keys: {len(members)})"


def _shape_difference(
    want: Any,
    wanted: _Members | None,
    actual: Any,
    received: _Members | None,
) -> str | None:
    keys_differ = False
    if (
        wanted is not None
        and received is not None
        and type(wanted) is type(received)
        and len(wanted) == len(received)
    ):
        if isinstance(wanted, range):
            return None
        if set(wanted) == set(received):
            wanted.sort(key=utf16_order)
            return None
        keys_differ = True
    reason = f"expected {_describe_node(want, wanted)}, got {_describe_node(actual, received)}"
    return f"{reason}; keys differ" if keys_differ else reason


def _exact_result(
    stack: list[_Cursor], reason: str, *, passed: bool, show_path: bool = False
) -> ScoreValue:
    if stack or show_path:
        path = [cursor.members[cursor.next - 1] for cursor in stack]
        reason = f"at {describe_value(path)}: {reason}"
    return ScoreValue(int(passed), passed, reason)


def _reference_at(
    name: str, root: Any, cursor: _Cursor | None, key: int | str
) -> tuple[Any, _Members | None]:
    try:
        if isinstance(key, str):
            _check_reference_text(key, name)
        return _node(name, "expected", root if cursor is None else cursor.want[key])
    except Exception as error:
        if is_infrastructure_error(error):
            raise
        raise misuse(TypeError(error_message(error))) from error


def _compare_json(
    name: str,
    root: Any,
    raw: Any,
    output: Callable[[Any], Any] | None,
    fold: Callable[[str], str],
) -> ScoreValue:
    stack: list[_Cursor] = []
    cursor = None
    key: int | str = 0
    while True:
        want, wanted = _reference_at(name, root, cursor, key)
        if wanted is not None and len(stack) >= 500:
            raise misuse(ValueError(f"{name}: exact compares at most 500 levels"))
        actual, received = _node(
            name, "output", pick(raw, output) if cursor is None else cursor.actual[key]
        )
        if wanted is None and received is None:
            if isinstance(want, str) and isinstance(actual, str):
                passed = fold(want) == fold(actual)
            else:
                passed = isinstance(want, bool) == isinstance(actual, bool) and want == actual
            if not passed or not stack:
                reason = f"expected {describe_value(want)}, got {describe_value(actual)}"
                return _exact_result(stack, reason, passed=passed)
        else:
            difference = _shape_difference(want, wanted, actual, received)
            if difference is not None:
                return _exact_result(stack, difference, passed=False, show_path=True)
            assert wanted is not None
            stack.append(_Cursor(want, actual, wanted))

        while stack and stack[-1].next == len(stack[-1].members):
            stack.pop()
        if not stack:
            return ScoreValue(1, passed=True, reason="expected and output match")
        cursor = stack[-1]
        key = cursor.members[cursor.next]
        cursor.next += 1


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
    check_name("exact", name)
    for option, value in (("ignore_case", ignore_case), ("trim", trim)):
        if not isinstance(value, bool):
            raise TypeError(
                f"{name}: {option} must be a boolean, got {describe_value(value)}; "
                "pass a boolean, not a string or container"
            )
    wanted = expected_from(name, expected, lambda value: value)

    def fold(text: str) -> str:
        text = trim_text(text) if trim else text
        return lowercase(text) if ignore_case else text

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        return _compare_json(name, wanted(case), raw, output, fold)

    return compare


def _needles(name: str, value: Any) -> list[str]:
    if isinstance(value, str):
        items = [value]
    elif isinstance(value, list | tuple):
        items = list(value)
    else:
        items = []
    if not items or not all(isinstance(item, str) and item for item in items):
        raise TypeError(
            f"{name}: expected must be a non-empty string or a non-empty array "
            "of non-empty strings, got "
            f"{describe_value(items if isinstance(value, list | tuple) else value)}"
        )
    return items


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
    check_name("includes", name)
    if not isinstance(ignore_case, bool):
        raise TypeError(
            f"{name}: ignore_case must be a boolean, got {describe_value(ignore_case)}; "
            "pass a boolean, not a string or container"
        )
    if mode not in ("all", "any"):
        raise TypeError(f'{name}: mode must be "all" or "any", got {describe_value(mode)}')
    wanted = expected_from(name, expected, lambda value: _needles(name, value))

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        needles = wanted(case)
        text = string(name, "output", pick(raw, output))
        haystack = lowercase(text) if ignore_case else text
        found = [word for word in needles if (lowercase(word) if ignore_case else word) in haystack]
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
    check_name("regex", name)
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

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        text = string(name, "output", pick(raw, output))
        passed = pattern.search(text) is not None
        status = "matched" if passed else "no match"
        reason = f"expected a match for /{source}/{flags}, got {describe_value(text)}: {status}"
        return ScoreValue(int(passed), passed, reason)

    return compare


MAX_EDIT_WORK = 2_000_000


def edit_text(name: str, label: str, value: Any) -> str:
    """Validate bounded text for the aggregate similarity scorers."""
    if type(value) is not str:
        raise TypeError(f"{name}: {label} must be a string, got {describe_value(value)}")
    if len(value) > 10_000:
        raise ValueError(f"{name}: {label} must have at most 10000 code points")
    if not is_well_formed(value):
        # Keep the encoder error as the cause.
        try:
            value.encode("utf-8")
        except UnicodeEncodeError as error:
            raise TypeError(f"{name}: {label} must be valid Unicode") from error
    return value


def edit_similarity(distance: int, longest: int) -> float:
    return 1 - distance / longest if longest else 1


def levenshtein(a: Sequence[str], b: Sequence[str]) -> int:
    """Myers' bit-parallel Levenshtein distance over sequences of strings."""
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
    check_name("edit_distance", name)
    if not isinstance(ignore_case, bool):
        raise TypeError(
            f"{name}: ignore_case must be a boolean, got {describe_value(ignore_case)}; "
            "pass a boolean, not a string or container"
        )
    unit(name, "threshold", threshold)

    def check(value: Any) -> tuple[str, str]:
        text = string(name, "expected", value)
        folded = lowercase(text) if ignore_case else text
        if len(folded) > 10_000:
            raise ValueError(
                f"{name}: expected must have at most 10000 code points after lowercasing, "
                f"got {len(folded)}; shorten expected"
            )
        return text, folded

    wanted = expected_from(name, expected, check)

    @scorer(name=name, version="1")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        want, b = wanted(case)
        actual = string(name, "output", pick(raw, output))
        a = lowercase(actual) if ignore_case else actual
        longest = max(len(a), len(b))
        if longest > 10_000:
            raise ValueError(
                f"{name}: a string can have at most 10000 code points, "
                f"got {len(a)} (output) and {len(b)} (expected)"
            )
        distance = levenshtein(a, b)
        value = edit_similarity(distance, longest)
        passed = value >= threshold
        displayed = to_fixed(value, 3) if passed else js_number(value)
        reason = (
            f"expected {describe_value(want)} (similarity at least {js_number(threshold)}), "
            f"got {describe_value(actual)}; similarity {displayed}, distance {distance}"
        )
        return ScoreValue(value, passed, reason)

    return compare
