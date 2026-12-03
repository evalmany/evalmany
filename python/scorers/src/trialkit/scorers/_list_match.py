"""Optimal one-to-one matching of lists by pairwise similarity."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.adapter import misuse
from trialkit.core.internal import check_trial_dispatch, js_number
from trialkit.core.util import describe_value

from ._common import (
    UNSET,
    _Unset,
    expected_from,
    meets_similarity_threshold,
    pick,
    sum_similarities,
    unit,
)
from ._text import MAX_EDIT_WORK, edit_similarity, edit_text, levenshtein

_MAX_ITEMS = 200
_SHOWN = 5
_List = list[Any] | tuple[Any, ...]


def list_match(  # noqa: PLR0913 -- public scorer options are keyword-only.
    *,
    name: str = "list-match",
    threshold: float = 0.8,
    allow_extra: bool = False,
    similarity: Callable[[Any, Any], float] | None = None,
    output: Callable[[Any], _List | None] | None = None,
    expected: _Unset | _List | Callable[[Any], _List | None] = UNSET,
) -> Scorer[Any, Any, Any]:
    """Score the best one-to-one assignment of item similarities between lists."""
    if not isinstance(name, str) or not name:
        raise TypeError(f"list_match: name must be a non-empty string, got {describe_value(name)}")
    unit(name, "threshold", threshold)
    if not isinstance(allow_extra, bool):
        raise TypeError(f"{name}: allow_extra must be a boolean, got {describe_value(allow_extra)}")
    for option, value in (("similarity", similarity), ("output", output)):
        if value is not None and not callable(value):
            raise TypeError(f"{name}: {option} must be callable, got {describe_value(value)}")
    if similarity is not None:
        custom = similarity
        wanted = expected_from(name, expected, lambda value: _items(name, "expected", value))

        @scorer(name=name, version="1")
        def compare_custom(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
            want = wanted(case)
            check_trial_dispatch(ctx)
            actual = _items(name, "output", pick(raw, output))
            weights: list[list[float]] = []
            for i, a in enumerate(actual):
                row: list[float] = []
                for j, b in enumerate(want):
                    check_trial_dispatch(ctx)
                    weight = custom(a, b)
                    if type(weight) not in (float, int) or not 0 <= weight <= 1:
                        got = f", got {js_number(weight)}" if type(weight) is float else ""
                        raise misuse(
                            TypeError(
                                f"{name}: similarity({i}, {j}) must synchronously return "
                                f"a number from 0 to 1{got}"
                            )
                        )
                    row.append(float(weight))
                weights.append(row)
            return _summarize(weights, len(actual), len(want), threshold, allow_extra=allow_extra)

        return compare_custom

    wanted_text = expected_from(name, expected, lambda value: _texts(name, "expected", value))

    @scorer(name=name, version="1")
    def compare_text(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        want, expected_points = wanted_text(case)
        actual, output_points = _texts(name, "output", pick(raw, output))
        if output_points * expected_points > MAX_EDIT_WORK:
            raise ValueError(
                f"{name}: default similarity exceeds {MAX_EDIT_WORK} edit cells; "
                "shorten the lists or supply similarity"
            )
        weights = [
            [edit_similarity(levenshtein(a, b), max(len(a), len(b))) for b in want] for a in actual
        ]
        return _summarize(weights, len(actual), len(want), threshold, allow_extra=allow_extra)

    return compare_text


def _items(name: str, label: str, value: Any) -> tuple[Any, ...]:
    if type(value) not in (list, tuple):
        raise TypeError(f"{name}: {label} must be a list, got {describe_value(value)}")
    if len(value) > _MAX_ITEMS:
        raise ValueError(
            f"{name}: {label} must have at most {_MAX_ITEMS} items, got length {len(value)}"
        )
    return tuple(value)


def _texts(name: str, label: str, value: Any) -> tuple[list[str], int]:
    items = [
        edit_text(name, f"{label}[{i}]", item) for i, item in enumerate(_items(name, label, value))
    ]
    return items, sum(max(1, len(item)) for item in items)


def _limited(items: list[str] | list[int]) -> str:
    if not items:
        return "none"
    more = f" (+{len(items) - _SHOWN} more)" if len(items) > _SHOWN else ""
    return ", ".join(map(str, items[:_SHOWN])) + more


def _summarize(
    weights: list[list[float]], n: int, m: int, threshold: float, *, allow_extra: bool
) -> ScoreValue:
    assignment = _assign(weights, max(n, m)) if n and m else []
    pairs: list[list[int | float]] = []
    links: list[str] = []
    unmatched_output: list[int] = []
    matched_expected: set[int] = set()
    scores: list[float] = []
    for i in range(n):
        j = assignment[i] if assignment else m
        weight = weights[i][j] if j < m else 0
        if weight == 0:
            unmatched_output.append(i)
        else:
            scores.append(weight)
            links.append(f"{i}->{j}")
            if len(pairs) < _SHOWN:
                pairs.append([i, j, weight])
            matched_expected.add(j)
    unmatched_expected = [j for j in range(m) if j not in matched_expected]
    denominator = m if allow_extra else max(n, m)
    value = 1.0 if n == m == 0 else sum_similarities(scores) / max(1, denominator)
    passed = meets_similarity_threshold(value, threshold)
    rounded = " (within rounding)" if passed and value < threshold else ""
    reason = (
        f"similarity {js_number(value)} (minimum {js_number(threshold)}){rounded}; "
        f"matched {_limited(links)}; unmatched output {_limited(unmatched_output)}; "
        f"unmatched expected {_limited(unmatched_expected)}"
    )
    return ScoreValue(value, passed, reason, {"pairs": pairs})


def _negative_cost(weight: float) -> int:
    # Express the binary64 weight in exact integer units of 2^-1074.
    numerator, denominator = weight.as_integer_ratio()
    return -numerator << (1075 - denominator.bit_length())


def _assign(weights: list[list[float]], size: int) -> list[int]:
    """Shortest augmenting path Hungarian, with row and column 0 as sentinels."""
    costs = [[_negative_cost(weight) for weight in row] for row in weights]
    u = [0] * (size + 1)
    v = [0] * (size + 1)
    owner = [0] * (size + 1)
    parent = [0] * (size + 1)
    unseen = 1 << 1100  # Exceeds every possible slack with weights <= 2^1074 and size <= 200.
    for i in range(1, size + 1):
        owner[0] = i
        used = [False] * (size + 1)
        slack = [unseen] * (size + 1)
        column = 0
        while True:
            used[column] = True
            row = owner[column]
            cost = costs[row - 1] if row <= len(costs) else ()
            potential = u[row]
            delta = unseen
            next_column = 0
            for j in range(1, size + 1):
                if used[j]:
                    continue
                reduced = (cost[j - 1] if j <= len(cost) else 0) - potential - v[j]
                if reduced < slack[j]:
                    slack[j] = reduced
                    parent[j] = column
                if slack[j] < delta:
                    delta = slack[j]
                    next_column = j
            for j in range(size + 1):
                if used[j]:
                    u[owner[j]] += delta
                    v[j] -= delta
                else:
                    slack[j] -= delta
            column = next_column
            if owner[column] == 0:
                break
        while column:
            previous = parent[column]
            owner[column] = owner[previous]
            column = previous
    assignment = [0] * size
    for j in range(1, size + 1):
        assignment[owner[j] - 1] = j - 1
    return assignment
