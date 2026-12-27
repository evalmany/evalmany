"""Paired case intervals and the one-sided Fisher tail of a case flip."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence

from evalmany.cli._history.types import CaseRecord
from evalmany.cli._model._counts import add_counts
from evalmany.cli._model.types import PairedRateChange

_MAX_TERMS = 10_000_000


def paired_change(
    pairs: Sequence[tuple[Mapping[str, int] | CaseRecord, Mapping[str, int] | CaseRecord]],
    reason: str | None = None,
) -> PairedRateChange:
    """Agresti-Min Wald+2 through the moments of paired case-rate differences."""
    before = after = total = squares = 0.0
    base_trials = head_trials = 0
    infer = reason is None and bool(pairs)
    for base, head in pairs:
        bn = add_counts("paired base case trials", base["passes"], base["failures"])
        hn = add_counts("paired head case trials", head["passes"], head["failures"])
        if bn == 0 or hn == 0:
            raise ValueError("paired_change: each case needs counted trials on both sides")
        base_trials = add_counts("counted trials", base_trials, bn)
        head_trials = add_counts("counted trials", head_trials, hn)
        b = base["passes"] / bn
        h = head["passes"] / hn
        before += b
        after += h
        if infer:
            d = h - b
            total += d
            squares += d * d
    n = len(pairs)
    result: PairedRateChange = {
        "base": before / n if n else None,
        "head": after / n if n else None,
        "cases": n,
        "baseTrials": base_trials,
        "headTrials": head_trials,
        "change": None,
    }
    if infer:
        adjusted = n + 2
        mean = total / adjusted
        variance = (squares + 1) / adjusted - mean * mean
        radius = 1.959963984540054 * math.sqrt(max(0, variance) / adjusted)
        result["change"] = {
            "difference": total / n,
            "low": -1 if n == 1 else max(-1, mean - radius),
            "high": 1 if n == 1 else min(1, mean + radius),
        }
    if reason is not None:
        result["reason"] = reason
    return result


class FisherLimitError(Exception):
    """The Fisher tail has too many possible tables for an interactive comparison."""

    def __init__(
        self,
        base: Mapping[str, int] | CaseRecord,
        head: Mapping[str, int] | CaseRecord,
        terms: int,
        limit: int | None = None,
        used: int | None = None,
    ) -> None:
        limit = _MAX_TERMS if limit is None else limit
        self.context: str | None = None
        super().__init__(
            (
                f"Fisher test has {terms} terms (limit {limit}); "
                if used is None
                else f"Fisher work needs {terms} more terms ({used} used; limit {limit}); "
            )
            + f"base {base['passes']} pass + {base['failures']} fail; "
            f"head {head['passes']} pass + {head['failures']} fail"
        )


class FisherBudget:
    """Preflight work shared by selected series; exact constant tails cost nothing."""

    def __init__(self, limit: int | None = None) -> None:
        self.limit = _MAX_TERMS if limit is None else limit
        self.used = 0

    def reserve(
        self,
        base: Mapping[str, int] | CaseRecord,
        head: Mapping[str, int] | CaseRecord,
        context: str,
    ) -> None:
        add_counts(
            "Fisher counts", base["passes"], base["failures"], head["passes"], head["failures"]
        )
        most = min(base["passes"] + head["passes"], head["passes"] + head["failures"])
        if head["passes"] == most:
            return
        terms = most - max(0, head["passes"] - base["failures"]) + 1
        if terms > self.limit - self.used:
            error = FisherLimitError(base, head, terms, self.limit, self.used)
            error.context = context
            raise error
        self.used += terms


def fall_p_value(
    base: Mapping[str, int] | CaseRecord, head: Mapping[str, int] | CaseRecord
) -> float:
    """One-sided Fisher lower tail, with mode-centered binary64 weights."""
    size = float(
        add_counts(
            "Fisher counts", base["passes"], base["failures"], head["passes"], head["failures"]
        )
    )
    head_passes = float(head["passes"])
    head_trials = head_passes + float(head["failures"])
    passes = float(base["passes"]) + head_passes
    failures = float(base["failures"]) + float(head["failures"])
    fewest = max(0.0, head_trials - failures)
    most = min(passes, head_trials)
    terms = int(most - fewest + 1.0)
    if head_passes == most:
        return 1.0
    if terms > _MAX_TERMS:
        raise FisherLimitError(base, head, terms)

    mode = int(max(fewest, min(most, math.floor(((head_trials + 1) * (passes + 1)) / (size + 2)))))
    total = 1.0
    tail = 1.0 if mode <= head_passes else 0.0
    weight = 1.0
    for k in range(mode, int(fewest), -1):
        weight = (weight * (k / (passes - k + 1))) * (
            (failures - head_trials + k) / (head_trials - k + 1)
        )
        total += weight
        if k - 1 <= head_passes:
            tail += weight
    weight = 1.0
    for k in range(mode + 1, int(most) + 1):
        weight = (weight * ((passes - k + 1) / k)) * (
            (head_trials - k + 1) / (failures - head_trials + k)
        )
        total += weight
        if k <= head_passes:
            tail += weight
    return tail / total
