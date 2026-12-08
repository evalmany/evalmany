"""Numeric tolerance and set-similarity scorers."""

from __future__ import annotations

import math
from collections.abc import Callable, Iterable, Mapping
from typing import Any, Literal

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.internal import js_number
from trialkit.core.util import describe_value, to_fixed

from ._common import UNSET, check_name, expected_from, finite, pick, unit


def numeric(  # noqa: PLR0913 -- public scorer options are keyword-only.
    *,
    name: str = "numeric",
    tolerance: float = 0,
    relative_tolerance: float = 0,
    scale: float | Literal["relative"] | None = None,
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    """Compare finite doubles with absolute and relative tolerances.

    No scale gives a binary value. A positive scale gives `max(0, 1 - d / scale)`;
    `"relative"` gives `1 - d / (|a| + |b|)`. Scale does not change the verdict.
    """
    check_name("numeric", name)
    tolerance = _non_negative(name, "tolerance", tolerance)
    relative_tolerance = _non_negative(name, "relative_tolerance", relative_tolerance)
    if scale is not None and scale != "relative":
        try:
            scale = finite(name, "scale", scale)
            valid_scale = scale > 0
        except (TypeError, OverflowError):
            valid_scale = False
        if not valid_scale:
            raise ValueError(
                f"{name}: scale must be 'relative' or a finite number above 0, "
                f"got {describe_value(scale)}"
            )
    wanted = expected_from(name, expected, lambda value: finite(name, "expected", value))
    limits = f"tolerance {js_number(tolerance)}"
    if relative_tolerance != 0:
        limits += f", relative tolerance {js_number(relative_tolerance)}"

    @scorer(name=name, version="4")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        want = wanted(case)
        actual = finite(name, "output", pick(raw, output))
        difference = abs(actual - want)
        passed = _within_tolerance(actual, want, difference, tolerance, relative_tolerance)
        if scale == "relative":
            value = relative_similarity(actual, want, difference)
        elif scale is None:
            value = int(passed)
        else:
            value = max(0, 1 - difference / scale)
        reason = (
            f"expected {js_number(want)} ({limits}), "
            f"got {js_number(actual)}; off by {js_number(difference)}"
        )
        return ScoreValue(value, passed, reason)

    return compare


def _non_negative(name: str, option: str, value: float) -> float:
    try:
        number = finite(name, option, value)
        if number >= 0:
            return number
    except (TypeError, OverflowError):
        pass
    raise ValueError(
        f"{name}: {option} must be a finite number of 0 or more, got {describe_value(value)}"
    )


def _within_tolerance(a: float, b: float, d: float, absolute: float, relative: float) -> bool:
    if d <= absolute:
        return True
    if relative == 0:
        return False
    largest = max(abs(a), abs(b))
    if math.isfinite(d):
        return d <= relative * largest
    # A power-of-two rescale keeps both sides comparable when the difference overflows.
    return abs(a / 2 - b / 2) <= relative * (largest / 2)


def relative_similarity(a: float, b: float, d: float) -> float:
    """Relative similarity of finite doubles, given their absolute difference."""
    if d == 0:
        return 1
    total = abs(a) + abs(b)
    if math.isfinite(total):
        return 1 - d / total
    return 1 - abs(a / 2 - b / 2) / (abs(a / 2) + abs(b / 2))


def _to_set(name: str, label: str, value: Any) -> dict[str | int | float, None]:
    if isinstance(value, str | bytes | Mapping) or not isinstance(value, Iterable):
        raise TypeError(
            f"{name}: {label} must be an iterable of strings or numbers, "
            f"got {describe_value(value)}"
        )
    items: dict[str | int | float, None] = {}
    for item in value:
        if not isinstance(item, str):
            try:
                item = finite(name, label, item)
            except (TypeError, OverflowError):
                raise TypeError(
                    f"{name}: {label} items must be strings or finite numbers, "
                    f"got {describe_value(item)}"
                ) from None
        items[item] = None
    return items


def _listed(items: list[str | int | float]) -> str:
    if not items:
        return "none"
    text = ", ".join(describe_value(item) for item in items[:10])
    return f"{text}, and {len(items) - 10} more" if len(items) > 10 else text


def set_match(
    *,
    name: str = "set-match",
    metric: Literal["f1", "jaccard", "precision", "recall"] = "f1",
    threshold: float = 1,
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    """Compare iterables of strings and finite numbers as sets; duplicates count once.

    Default metric: `f1`. Pass at `threshold` or above (default: 1).
    With `f1`, 1 requires equal sets. Two empty sets score 1.
    Strings, bytes and mappings are not item iterables for this scorer.
    """
    check_name("set_match", name)
    if metric not in ("f1", "jaccard", "precision", "recall"):
        raise TypeError(
            f"{name}: metric must be one of f1, jaccard, precision, recall, "
            f"got {describe_value(metric)}"
        )
    unit(name, "threshold", threshold)
    wanted = expected_from(name, expected, lambda value: _to_set(name, "expected", value))

    @scorer(name=name, version="4")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        want = wanted(case)
        actual = _to_set(name, "output", pick(raw, output))
        extra = [item for item in actual if item not in want]
        missing = [item for item in want if item not in actual]
        hits = len(actual) - len(extra)
        if not actual and not want:
            value = 1.0
        elif not hits:
            value = 0.0
        else:
            denominators = {
                "f1": len(actual) + len(want),
                "jaccard": len(actual) + len(want) - hits,
                "precision": len(actual),
                "recall": len(want),
            }
            value = (2 * hits if metric == "f1" else hits) / denominators[metric]
        passed = value >= threshold
        displayed = to_fixed(value, 3) if passed else js_number(value)
        reason = (
            f"{metric} {displayed}; expected {len(want)} items, got {len(actual)}; "
            f"missing {_listed(missing)}; extra {_listed(extra)}"
        )
        return ScoreValue(value, passed, reason)

    return compare
