"""Numeric tolerance and set-similarity scorers."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping
from typing import Any, Literal

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.internal import js_number
from trialkit.core.util import describe_value, to_fixed

from ._common import UNSET, expected_from, finite, pick, unit


def numeric(
    *,
    name: str = "numeric",
    tolerance: float = 0,
    scale: float | None = None,
    output: Callable[[Any], Any] | None = None,
    expected: Any = UNSET,
) -> Scorer[Any, Any, Any]:
    """Pass when the absolute difference is at most `tolerance` (default: 0).

    Without `scale`, the score is binary. With positive `scale`, score
    `max(0, 1 - difference / scale)`; tolerance still decides pass.
    """
    try:
        tolerance = finite(name, "tolerance", tolerance)
        valid_tolerance = tolerance >= 0
    except (TypeError, OverflowError):
        valid_tolerance = False
    if not valid_tolerance:
        raise ValueError(
            f"{name}: tolerance must be a finite number of 0 or more, "
            f"got {describe_value(tolerance)}"
        )
    if scale is not None:
        try:
            scale = finite(name, "scale", scale)
            valid_scale = scale > 0
        except (TypeError, OverflowError):
            valid_scale = False
        if not valid_scale:
            raise ValueError(
                f"{name}: scale must be a finite number above 0, got {describe_value(scale)}"
            )
    wanted = expected_from(name, expected, lambda value: finite(name, "expected", value))

    @scorer(name=name, version="4")
    def compare(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        want = wanted(case)
        actual = finite(name, "output", pick(raw, output))
        difference = abs(actual - want)
        passed = difference <= tolerance
        value = int(passed) if scale is None else max(0, 1 - difference / scale)
        reason = (
            f"expected {js_number(want)} (tolerance {js_number(tolerance)}), "
            f"got {js_number(actual)}; off by {js_number(difference)}"
        )
        return ScoreValue(value, passed, reason)

    return compare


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
