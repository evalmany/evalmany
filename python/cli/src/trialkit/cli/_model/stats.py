"""Two statistics of a comparison: the smallest fall of the trial pass rate that the rate rule
detects, and the p-value of the fall of one case.

They use the same floating-point steps as the TypeScript command line (`model/stats.ts`).
"""

from __future__ import annotations

import math
from collections.abc import Iterator, Mapping
from typing import Literal

from trialkit.cli._history.types import CaseRecord
from trialkit.cli._model._counts import add_counts
from trialkit.core.stats import Rate, rate_difference

# The share of comparisons in which `detectable_fall` detects its fall.
_POWER = 0.8
# How close `detectable_fall` comes to the smallest fall: 0.01 percentage points.
_TOLERANCE = 1e-4
# A base count less likely than this does not change the power by a visible amount.
_NEGLIGIBLE = 1e-12
# Maximum terms in either binomial distribution or a Fisher tail.
_MAX_TERMS = 10_000_000


def detectable_fall(base: Rate, head: Rate) -> float | Literal["too many trials to compute"] | None:
    """The smallest fall of the trial pass rate that the rate rule detects in 80% of comparisons;
    None when even a fall to 0 is not detected that often, or a reason when the term limit is
    exceeded.

    The rule fires when the 95% interval of the change (`rate_difference`) is below 0. The chance
    is exact under the model of independent trials: the base passes are binomial at the base rate,
    and the head passes binomial at the lower rate. Trials that agree more than independent ones
    (one case run several times, a shared cache) make the real smallest fall larger.
    """
    if base.n >= _MAX_TERMS or head.n >= _MAX_TERMS:
        return "too many trials to compute"
    base_rate = base.passes / base.n
    if base_rate == 0:
        return None
    # The firing limits rise with the base count, so each power calculation streams the head CDF.
    counts = [
        (weight, _firing_limit(Rate(passes, base.n), head.n))
        for passes, weight in enumerate(_binomial(base.n, base_rate))
        if weight >= _NEGLIGIBLE
    ]

    def power(head_rate: float) -> float:
        chances = iter(_binomial(head.n, head_rate))
        through = -1
        below = 0.0
        result = 0.0
        for weight, limit in counts:
            if limit < 0:
                continue
            while through < limit:
                below += next(chances)
                through += 1
            result += weight * below
        return result

    if power(0) < _POWER:
        return None
    missed = 0.0
    detected = base_rate
    while detected - missed > _TOLERANCE:
        fall = (missed + detected) / 2
        if power(base_rate - fall) >= _POWER:
            detected = fall
        else:
            missed = fall
    return detected


def _firing_limit(base: Rate, n: int) -> int:
    """The largest head count of `n` trials at which the 95% interval of the change from the base
    is below 0, or -1 when there is none. The upper end of the interval rises with the head count,
    so a binary search finds it."""
    fires = -1
    holds = n + 1
    while holds - fires > 1:
        passes = (fires + holds) // 2
        if rate_difference(Rate(passes, n), base).high < 0:
            fires = passes
        else:
            holds = passes
    return fires


def _binomial(n: int, p: float) -> Iterator[float]:
    """The chances of 0 to n passes of n independent trials that each pass with probability p."""
    if p <= 0 or p >= 1:
        certain = 0 if p <= 0 else n
        for passes in range(n + 1):
            yield 1.0 if passes == certain else 0.0
        return
    # In logs, so that a large n does not underflow the first terms.
    odds = math.log(p) - math.log1p(-p)
    log = n * math.log1p(-p)
    yield math.exp(log)
    for passes in range(1, n + 1):
        log += math.log((n - passes + 1) / passes) + odds
        yield math.exp(log)


class FisherLimitError(Exception):
    """The Fisher tail has too many possible tables for an interactive comparison."""

    def __init__(
        self, base: Mapping[str, int] | CaseRecord, head: Mapping[str, int] | CaseRecord, terms: int
    ) -> None:
        self.context: str | None = None
        super().__init__(
            f"Fisher test has {terms} terms (limit {_MAX_TERMS}); "
            f"base {base['passes']} pass + {base['failures']} fail; "
            f"head {head['passes']} pass + {head['failures']} fail"
        )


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
    if terms > _MAX_TERMS:
        raise FisherLimitError(base, head, terms)
    if head_passes == most:
        return 1.0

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
