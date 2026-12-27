"""Pairwise verdicts: the summary of the verdicts of one scorer, and the comparison of two runs."""

from __future__ import annotations

from collections.abc import Collection, Mapping, Sequence
from typing import Any, Literal

from evalmany.cli._history.types import (
    IntervalRange,
    PairwiseCase,
    PairwiseCounts,
    PairwiseSummary,
)
from evalmany.cli._model._counts import add_counts, sum_counts
from evalmany.cli._util import names_order, square, total
from evalmany.core import wilson
from evalmany.core.internal import json_text
from evalmany.core.util import score_interval

_CountField = Literal[
    "candidate", "baseline", "tie", "orderFlips", "orderReported", "agreedNotWorse"
]


def pairwise_summary(name: str, version: str, cases: list[PairwiseCase]) -> PairwiseSummary:
    """Summarizes recognized verdicts in their recorded case order. Cases must not be empty.

    The not-worse rate counts only verdicts with recorded agreement between the two orders.
    """
    scorer = json_text(f"{name}@{version}")

    def total_of(field: _CountField) -> int:
        return sum_counts(f"{field} of scorer {scorer}", (item[field] for item in cases))

    def verdicts(item: PairwiseCase) -> int:
        case_id = json_text(item["caseId"])
        return add_counts(
            f"verdicts of case {case_id}", item["candidate"], item["baseline"], item["tie"]
        )

    counts: PairwiseCounts = {
        "candidate": total_of("candidate"),
        "baseline": total_of("baseline"),
        "tie": total_of("tie"),
        "orderFlips": total_of("orderFlips"),
        "orderReported": total_of("orderReported"),
        "agreedNotWorse": total_of("agreedNotWorse"),
    }
    n = sum_counts(f"verdicts of scorer {scorer}", (verdicts(item) for item in cases))
    agreed = counts["orderReported"] - counts["orderFlips"]
    return {
        "name": name,
        "version": version,
        **counts,
        "n": n,
        "candidateShare": (counts["candidate"] + counts["tie"] / 2) / n,
        "candidateShareInterval": case_interval(
            [(item["candidate"] + item["tie"] / 2, verdicts(item)) for item in cases]
        ),
        "notWorseRate": None if agreed == 0 else counts["agreedNotWorse"] / agreed,
        "notWorseInterval": case_interval(
            [(item["agreedNotWorse"], item["orderReported"] - item["orderFlips"]) for item in cases]
        ),
        "orderFlipRate": (
            None if counts["orderReported"] == 0 else counts["orderFlips"] / counts["orderReported"]
        ),
        "orderFlipInterval": case_interval(
            [(item["orderFlips"], item["orderReported"]) for item in cases]
        ),
        "cases": cases,
    }


def case_interval(cases: Sequence[tuple[float, int]]) -> IntervalRange:
    """A nominal 95% score interval for the pooled rate.

    The effective sample size is at most the weighted number of independent cases,
    (sum n)^2 / sum(n^2); observed between-case variance can reduce it further. This keeps
    uncertainty when every case has the same result, and accounts for unequal numbers of trials
    per case. Coverage is approximate, not guaranteed. A value is a sum of scores from 0 to 1,
    such as a tie as half a win. No counted trials gives 0 to 1.
    """
    counted = [(value, n) for value, n in cases if n > 0]
    trials = sum_counts("counted verdicts", (n for _, n in counted))
    if trials == 0:
        interval = wilson(0, 0)
        return {"low": interval.low, "high": interval.high}
    rate = total(value for value, _ in counted) / trials
    case_weights = sum(n * n for _, n in counted)
    effective_cases = trials * trials / case_weights
    independent = (rate * (1 - rate)) / trials
    cluster = len(counted)
    if cluster < 2 or independent == 0:
        return _interval(rate, effective_cases)
    spread = total(square(value - rate * n) for value, n in counted)
    between = ((cluster / (cluster - 1)) * spread) / (trials * trials)
    return _interval(rate, min(effective_cases, trials / max(1, between / independent)))


def _interval(rate: float, n: float) -> IntervalRange:
    interval = score_interval(rate, n)
    return {"low": interval.low, "high": interval.high}


def compare_pairwise(
    base: Sequence[PairwiseSummary],
    head: Sequence[PairwiseSummary],
    case_ids: Collection[str],
) -> list[dict[str, Any]]:
    """Pairs scorers and uses only cases that both runs scored and that have the same input."""
    base_by_scorer = {_key(item): item for item in base}
    head_by_scorer = {_key(item): item for item in head}
    keys = list(dict.fromkeys([*base_by_scorer, *head_by_scorer]))
    results = [
        _compare_scorer(base_by_scorer.get(key), head_by_scorer.get(key), case_ids) for key in keys
    ]
    results.sort(key=lambda item: (names_order(item["name"]), names_order(item["version"])))
    return results


def _key(item: Mapping[str, Any]) -> tuple[str, str]:
    return item["name"], item["version"]


def _compare_scorer(
    base: PairwiseSummary | None, head: PairwiseSummary | None, case_ids: Collection[str]
) -> dict[str, Any]:
    scorer = base if base is not None else head
    if scorer is None:
        raise ValueError("pairwise scorer is missing")
    name, version = scorer["name"], scorer["version"]
    head_cases = {item["caseId"]: item for item in (head["cases"] if head else [])}
    before = [
        item
        for item in (base["cases"] if base else [])
        if item["caseId"] in case_ids and item["caseId"] in head_cases
    ]
    after = [head_cases[item["caseId"]] for item in before]
    base_excluded = (len(base["cases"]) if base else 0) - len(before)
    head_excluded = (len(head["cases"]) if head else 0) - len(after)
    if base is None or head is None or not before:
        return {
            "name": name,
            "version": version,
            "base": base,
            "head": head,
            "comparedCases": 0,
            "baseExcluded": base_excluded,
            "headExcluded": head_excluded,
            "change": None,
            "reason": (
                "no shared scored cases with the same input"
                if base is not None and head is not None
                else "scorer absent on one side"
            ),
        }
    a = pairwise_summary(name, version, before)
    b = pairwise_summary(name, version, after)
    return {
        "name": name,
        "version": version,
        "base": a,
        "head": b,
        "comparedCases": len(before),
        "baseExcluded": base_excluded,
        "headExcluded": head_excluded,
        "change": {
            "candidate": b["candidate"] - a["candidate"],
            "baseline": b["baseline"] - a["baseline"],
            "tie": b["tie"] - a["tie"],
            "candidateShare": b["candidateShare"] - a["candidateShare"],
            "notWorseRate": (
                None
                if a["notWorseRate"] is None or b["notWorseRate"] is None
                else b["notWorseRate"] - a["notWorseRate"]
            ),
            "orderFlipRate": (
                None
                if a["orderFlipRate"] is None or b["orderFlipRate"] is None
                else b["orderFlipRate"] - a["orderFlipRate"]
            ),
            "orderFlips": b["orderFlips"] - a["orderFlips"],
            "orderReported": b["orderReported"] - a["orderReported"],
        },
    }
