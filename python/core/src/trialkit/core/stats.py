import math
from collections.abc import Iterable
from dataclasses import dataclass

from trialkit.core._jsontext import describe_value, exceeds_doubles, whole_number
from trialkit.core._results import CaseResult

__all__ = [
    "Interval",
    "PassRates",
    "Rate",
    "RateDifference",
    "pass_at_k",
    "pass_hat_k",
    "pass_rates",
    "rate_difference",
    "wilson",
]

_Z_95 = 1.959963984540054


@dataclass(frozen=True, slots=True)
class Interval:
    """A closed interval of rates."""

    low: float
    high: float


@dataclass(frozen=True, slots=True)
class Rate:
    """`passes` out of `n` observations."""

    passes: int
    n: int


@dataclass(frozen=True, slots=True)
class RateDifference:
    """`a.passes / a.n - b.passes / b.n`, with its 95% interval."""

    difference: float
    low: float
    high: float


@dataclass(frozen=True, slots=True)
class PassRates:
    """The pass counts of the cases that ran to a verdict, as cases and as trials."""

    cases: Rate
    trials: Rate


def wilson(passes: int, n: int) -> Interval:
    """The 95% Wilson score interval of a pass rate. With n = 0 the interval is [0, 1].

    The counts are whole numbers: an `int`, or a `float` such as `3.0`.
    """
    successes, total = _double_count(passes), _double_count(n)
    if successes is None or total is None or not 0 <= successes <= total:
        raise ValueError(
            "wilson: need integers 0 <= passes <= n, "
            f"got passes={describe_value(passes)}, n={describe_value(n)}"
        )
    if total == 0:
        return Interval(0.0, 1.0)

    return _score_bounds(successes / total, total)


def score_interval(rate: float, n: float) -> Interval:
    """Wilson's 95% score formula for a rate and any finite `n > 0`.

    With a whole count it is `wilson`. An effective number of observations, such as trials divided
    by a design effect, widens it. For non-binary scores the result is an approximation. Raises a
    `ValueError` unless `0 <= rate <= 1` and `n > 0` is finite.
    """
    if not (_is_finite(rate) and _is_finite(n) and 0 <= rate <= 1 and n > 0):
        raise ValueError(
            "score_interval: need 0 <= rate <= 1 and a finite n > 0, "
            f"got rate={describe_value(rate)}, n={describe_value(n)}"
        )
    return _score_bounds(float(rate), float(n))


def _is_finite(value: object) -> bool:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    return not exceeds_doubles(value) if isinstance(value, int) else math.isfinite(value)


def _score_bounds(p: float, n: float) -> Interval:
    """Wilson's formula. A rate of 0 or 1 gets its exact limit at that end."""
    z2 = _Z_95 * _Z_95
    denominator = n + z2
    center = (p * n + z2 / 2) / denominator
    half = _Z_95 * math.sqrt(p * (1 - p) * n + z2 / 4) / denominator

    return Interval(
        low=0.0 if p == 0 else max(0.0, center - half),
        high=1.0 if p == 1 else min(1.0, center + half),
    )


def _double_count(value: object) -> float | None:
    count = whole_number(value)
    if count is None or exceeds_doubles(count):
        return None
    return float(count)


def pass_at_k(passes: int, n: int, k: int) -> float:
    """Estimate the chance that at least one of k trials passes, without replacement."""
    successes, total, draws = _pass_k_counts("pass_at_k", passes, n, k)
    if successes == 0:
        return 0.0
    if draws == 1:
        return successes / total
    failures = total - successes
    if draws > failures or successes > total - draws:
        return 1.0
    none = 1.0
    hit = 0.0
    for i in range(draws):
        remaining = total - i
        if none > 0.5:
            hit += none * (successes / remaining)
        none *= (failures - i) / remaining
    return hit if none > 0.5 else 1 - none


def pass_hat_k(passes: int, n: int, k: int) -> float:
    """Estimate the chance that all k trials pass, without replacement."""
    successes, total, draws = _pass_k_counts("pass_hat_k", passes, n, k)
    return _all_pass(successes, total, draws)


def _pass_k_counts(name: str, passes: int, n: int, k: int) -> tuple[float, float, int]:
    successes, total, draws = _double_count(passes), _double_count(n), _double_count(k)
    if (
        successes is None
        or total is None
        or draws is None
        or not 0 <= successes <= total
        or not 1 <= draws <= total
    ):
        raise ValueError(
            f"{name}: need integers 0 <= passes <= n and 1 <= k <= n, "
            f"got passes={describe_value(passes)}, n={describe_value(n)}, k={describe_value(k)}"
        )
    return successes, total, int(draws)


def _all_pass(good: float, n: float, k: int) -> float:
    if good < k:
        return 0.0
    if good == n:
        return 1.0
    product = 1.0
    for i in range(k):
        if product == 0:
            break
        product *= (good - i) / (n - i)
    return product


def _hypot(x: float, y: float) -> float:
    """`sqrt(x² + y²)`. `math.hypot` and `Math.hypot` of JavaScript round differently in the last
    bit; this takes basic operations only, so both languages give the same bits for an interval."""
    return math.sqrt(x * x + y * y)


def _rate_and_interval(rate: Rate) -> tuple[float, Interval]:
    """The rate and its Wilson interval from the same binary64 counts, as TypeScript has them."""
    interval = wilson(rate.passes, rate.n)
    return float(rate.passes) / float(rate.n), interval


def rate_difference(a: Rate, b: Rate) -> RateDifference:
    """The difference of two independent pass rates, `a - b`, with its 95% interval
    (Newcombe's hybrid score method, from the two Wilson intervals)."""
    if a.n == 0 or b.n == 0:
        raise ValueError("rate_difference: each rate needs n > 0")
    (pa, ia), (pb, ib) = _rate_and_interval(a), _rate_and_interval(b)
    difference = pa - pb
    return RateDifference(
        difference=difference,
        low=difference - _hypot(pa - ia.low, ib.high - pb),
        high=difference + _hypot(ia.high - pa, pb - ib.low),
    )


@dataclass(slots=True)
class _PassRateCounts:
    """Mutable counts for the one decided-case denominator used by rates and reporters."""

    case_passes: int = 0
    case_n: int = 0
    trial_passes: int = 0
    trial_n: int = 0

    def add(self, outcome: str, passes: int, failures: int) -> None:
        """Count one case and its passing and failing trials if it has a decided verdict."""
        if outcome not in ("pass", "fail"):
            return
        self.case_passes += outcome == "pass"
        self.case_n += 1
        self.trial_passes += passes
        self.trial_n += passes + failures


def pass_rates(results: Iterable[CaseResult]) -> PassRates:
    """The pass counts of the cases that ran to a verdict.

    `cases` counts the cases with the outcome `pass` out of the cases with the outcome `pass` or
    `fail`. `trials` counts the passing trials out of the counted trials (pass and fail trials) of
    those cases. A case with another outcome (`error`, `skip`, `xfail` or `xpass`) is in neither
    count, and neither are its trials. `rate()` counts this way, so that a report and a set check
    give the same numbers. With no case that has a verdict, `n` is `0` in both.
    """
    counts = _PassRateCounts()
    for result in results:
        counts.add(result.outcome, result.passes, result.failures)
    return PassRates(
        cases=Rate(counts.case_passes, counts.case_n),
        trials=Rate(counts.trial_passes, counts.trial_n),
    )
