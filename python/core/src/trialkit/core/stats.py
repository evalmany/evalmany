import math
from collections.abc import Iterable
from dataclasses import dataclass

from trialkit.core.results import CaseResult

_Z_95 = 1.959963984540054


@dataclass(frozen=True, slots=True)
class Interval:
    low: float
    high: float


@dataclass(frozen=True, slots=True)
class Rate:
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
    """The 95% Wilson score interval of a pass rate. With n = 0 the interval is [0, 1]."""
    if not (_is_int(passes) and _is_int(n) and 0 <= passes <= n):
        raise ValueError(f"wilson: need integers 0 <= passes <= n, got passes={passes!r}, n={n!r}")
    if n == 0:
        return Interval(0.0, 1.0)

    p = passes / n
    z2 = _Z_95 * _Z_95
    denominator = 1 + z2 / n
    center = (p + z2 / (2 * n)) / denominator
    half = _Z_95 * math.sqrt(p * (1 - p) / n + z2 / (4 * n * n)) / denominator

    return Interval(
        low=0.0 if passes == 0 else center - half,
        high=1.0 if passes == n else center + half,
    )


def rate_difference(a: Rate, b: Rate) -> RateDifference:
    """The difference of two independent pass rates, `a - b`, with its 95% interval
    (Newcombe's hybrid score method, from the two Wilson intervals)."""
    if a.n == 0 or b.n == 0:
        raise ValueError("rate_difference: each rate needs n > 0")
    pa, pb = a.passes / a.n, b.passes / b.n
    ia, ib = wilson(a.passes, a.n), wilson(b.passes, b.n)
    difference = pa - pb
    return RateDifference(
        difference=difference,
        low=difference - math.hypot(pa - ia.low, ib.high - pb),
        high=difference + math.hypot(ia.high - pa, pb - ib.low),
    )


def pass_rates(results: Iterable[CaseResult]) -> PassRates:
    """The pass counts of the cases that ran to a verdict.

    `cases` counts the cases with the outcome `pass` out of the cases with the outcome `pass` or
    `fail`. `trials` counts the passing trials out of the counted trials (pass and fail trials) of
    those cases. A case with another outcome (`error`, `skip`, `xfail` or `xpass`) is in neither
    count, and neither are its trials. `rate()` counts this way, so that a report and a set check
    give the same numbers. With no case that has a verdict, `n` is `0` in both.
    """
    case_passes = case_n = trial_passes = trial_n = 0
    for result in results:
        if result.outcome not in ("pass", "fail"):
            continue
        case_passes += result.outcome == "pass"
        case_n += 1
        trial_passes += result.passes
        trial_n += result.passes + result.failures
    return PassRates(cases=Rate(case_passes, case_n), trials=Rate(trial_passes, trial_n))


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)
