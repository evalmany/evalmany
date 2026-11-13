"""Set checks: a pass rate over many cases, and the rules that decide when a check can run."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from fractions import Fraction
from typing import Any, Literal

from trialkit.core.definitions import CasePredicate, EvalCase, PartialChecks, ScoreValue, SetCheck
from trialkit.core.errors import error_class, to_error_info
from trialkit.core.results import CaseResult, CheckResult
from trialkit.core.score import parse_score
from trialkit.core.stats import pass_rates, wilson
from trialkit.core.util import describe_value, error_message, js_number


def tag(name: str) -> CasePredicate:
    """Selects the cases that have the tag."""
    return lambda case: name in case.tags


@dataclass(frozen=True, slots=True)
class RateCheck:
    """A pass-rate check. Make one with `rate(...).at_least(threshold)`."""

    name: str
    where: CasePredicate | None
    over: Literal["cases", "trials"]
    threshold: float

    def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
        rates = pass_rates(results)
        chosen = {"cases": rates.cases, "trials": rates.trials}[self.over]
        passes, n = chosen.passes, chosen.n
        value = passes / n if n > 0 else math.nan
        interval = wilson(passes, n)
        return ScoreValue(
            value=value,
            passed=value >= self.threshold,
            reason=(
                f"{passes}/{n} {self.over} passed ({_percent(value)}, "
                f"95% CI {_percent(interval.low)}\u2013{_percent(interval.high)}); "
                f"needs ≥ {_percent(self.threshold)}"
            ),
            data={
                "passes": passes,
                "n": n,
                "low": interval.low,
                "high": interval.high,
                "threshold": self.threshold,
            },
        )


@dataclass(frozen=True, slots=True)
class RateBuilder:
    """What `rate(...)` returns. Call `at_least(threshold)` to get the set check."""

    name: str
    where: CasePredicate | None
    over: Literal["cases", "trials"]

    def at_least(self, threshold: float) -> RateCheck:
        """The check passes when the rate is at least `threshold`, from 0 to 1."""
        __tracebackhide__ = True
        is_number = isinstance(threshold, int | float) and not isinstance(threshold, bool)
        if not (is_number and 0 <= threshold <= 1):
            raise ValueError(
                f"rate {describe_value(self.name)}: threshold must be from 0 to 1, "
                f"got {describe_value(threshold)}"
            )
        return RateCheck(name=self.name, where=self.where, over=self.over, threshold=threshold)


def rate(
    name: str,
    *,
    where: CasePredicate | None = None,
    over: Literal["cases", "trials"] | None = "cases",
) -> RateBuilder:
    """A pass-rate check: `rate("billing", where=tag("billing")).at_least(0.95)`.

    `over="cases"` (the default) is the rate of passing cases. `over="trials"` is the rate of
    passing trials over all counted trials; use it with a fixed number of trials
    (`early_stop=False`). `None` for `over` or `where` counts as not given. Raises a `ValueError`
    when `over` is neither of the two. The result is not a check yet: call `at_least(threshold)` on
    it, or the run refuses it (`checks[0].evaluate must be a function`).
    """
    __tracebackhide__ = True
    if over is None:
        over = "cases"
    if over not in ("cases", "trials"):
        raise ValueError(
            f"rate {describe_value(name)}: over must be 'cases' or 'trials', "
            f"got {describe_value(over)}"
        )
    return RateBuilder(name=name, where=where, over=over)


def evaluate_check(
    check: SetCheck,
    cases: Sequence[EvalCase[Any, Any]],
    results: Mapping[str, CaseResult],
    partial_checks: PartialChecks,
) -> CheckResult:
    """Runs one check over the cases that it covers.

    A check never passes or fails over a subset: when a covered case did not run in this process,
    the outcome is `skip` (or `fail` with `partial_checks="fail"`). A `where` that raises, and an
    `evaluate` that raises an infrastructure error, end the check in `error`. An `evaluate` that
    raises any other error fails the check, and the message of the error is its reason.
    """
    try:
        return _decide(check, cases, results, partial_checks)
    except Exception as error:
        return CheckResult(
            name=check.name,
            outcome="error",
            reason=f"the check threw: {to_error_info(error).message}",
        )


def skipped_while_running(
    cases: Sequence[CaseResult],
    checks: Sequence[CheckResult],
    dataset: Sequence[EvalCase[Any, Any]],
) -> tuple[list[CaseResult], int] | None:
    """Cases without a skip mark that skipped while running, if a set check skipped.

    Missing results are runner selections, not runtime skips. Dataset skip marks are deliberate.
    Return the skipped cases and the number of cases with results that could have run.
    """
    if not any(check.outcome == "skip" for check in checks):
        return None
    marked = {case.id for case in dataset if case.skip is not None}
    counted = [case for case in cases if case.case_id not in marked]
    skipped = [case for case in counted if case.outcome == "skip"]
    return (skipped, len(counted)) if skipped else None


def _evaluate(check: SetCheck, counted: Sequence[CaseResult]) -> CheckResult:
    """Calls `evaluate`. An error that is no infrastructure problem is the verdict of the check."""
    try:
        result = check.evaluate(counted)
    except Exception as error:
        if error_class(error) == "error":
            raise
        return CheckResult(name=check.name, outcome="fail", reason=error_message(error))
    return _check_result(check, result)


def _decide(
    check: SetCheck,
    cases: Sequence[EvalCase[Any, Any]],
    results: Mapping[str, CaseResult],
    partial_checks: PartialChecks,
) -> CheckResult:
    name = check.name
    where: CasePredicate | None = getattr(check, "where", None)
    # Cases marked `skip` in the dataset are left out by design, so they never make a check partial.
    covered = [c for c in cases if c.skip is None and (where is None or bool(where(c)))]
    if not covered:
        return CheckResult(name=name, outcome="error", reason="no cases match")

    ran = [
        result
        for c in covered
        if (result := results.get(c.id)) is not None and result.outcome != "skip"
    ]
    if len(ran) < len(covered):
        return CheckResult(
            name=name,
            outcome=partial_checks,
            reason=f"partial: {len(ran)} of {len(covered)} cases ran",
        )

    errored = sum(1 for r in ran if r.outcome == "error")
    if errored > 0:
        return CheckResult(
            name=name, outcome="error", reason=f"{errored} of {len(ran)} cases errored"
        )

    counted = [r for r in ran if r.outcome in ("pass", "fail")]
    if not counted:
        return CheckResult(name=name, outcome="skip", reason="every covered case is xfail or xpass")

    return _evaluate(check, counted)


def _check_result(check: SetCheck, result: object) -> CheckResult:
    """The outcome of a check from what `evaluate` returned.

    A result that is not a valid score ends in `error`, and the reason names the check. The result
    keeps only `value`, `reason` and `data`.
    """
    parsed = parse_score(result, "finite")
    if isinstance(parsed, str):
        return CheckResult(
            name=check.name, outcome="error", reason=f'check "{check.name}" returned {parsed}'
        )
    return CheckResult(
        name=check.name,
        outcome="pass" if parsed.passed else "fail",
        value=parsed.value,
        reason=parsed.reason,
        data=parsed.data,
    )


def _percent(fraction: float) -> str:
    """`fraction * 100` with one decimal and `%`, rounded as ECMAScript `toFixed(1)` does."""
    percent = fraction * 100
    if not math.isfinite(percent):
        return f"{js_number(percent)}%"
    # `toFixed` rounds the exact value of the number half up; `format` rounds half to even.
    tenths = math.floor(abs(Fraction(percent)) * 10 + Fraction(1, 2))
    sign = "-" if percent < 0 else ""
    return f"{sign}{tenths // 10}.{tenths % 10}%"
