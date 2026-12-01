"""Set checks: a pass rate over many cases, and the rules that decide when a check can run."""

from __future__ import annotations

import asyncio
import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from trialkit.core._definitions import CasePredicate, EvalCase, PartialChecks, ScoreValue, SetCheck
from trialkit.core._errors import error_class, is_misuse, misuse, to_error_info
from trialkit.core._jsontext import describe_value, exceeds_doubles, js_number, whole_number
from trialkit.core._results import CaseResult, CheckResult, detach
from trialkit.core._score import parse_score
from trialkit.core._util import (
    error_message,
    plain_result,
    require_plain_function,
    to_fixed,
)
from trialkit.core.stats import Rate, pass_rates, rate_difference, wilson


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
class NotWorseCheck:
    """A pass-rate check against a baseline. Make one with `rate(...).not_worse_than(baseline)`."""

    name: str
    where: CasePredicate | None
    over: Literal["cases", "trials"]
    baseline: Rate

    def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
        rates = pass_rates(results)
        chosen = {"cases": rates.cases, "trials": rates.trials}[self.over]
        passes, n = chosen.passes, chosen.n
        before = self.baseline
        change = rate_difference(Rate(passes, n), before)
        value = passes / n
        return ScoreValue(
            value=value,
            passed=change.high >= 0,
            reason=(
                f"{passes}/{n} {self.over} passed ({_percent(value)}); "
                f"baseline {before.passes}/{before.n} ({_percent(before.passes / before.n)}); "
                f"change 95% CI {_percent(change.low)} to {_percent(change.high)}; "
                "fails when the whole interval is below 0"
            ),
            data={
                "passes": passes,
                "n": n,
                "baseline": {"passes": before.passes, "n": before.n},
                "change": {
                    "difference": change.difference,
                    "low": change.low,
                    "high": change.high,
                },
            },
        )


@dataclass(frozen=True, slots=True)
class RateBuilder:
    """What `rate(...)` returns. Call `at_least(threshold)` or `not_worse_than(baseline)`."""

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

    def not_worse_than(self, baseline: Rate) -> NotWorseCheck:
        """Fail when the upper bound of the 95% Newcombe interval for the rate change is below zero.

        This check assumes independent observations. The CLI uses a paired case-mean interval
        instead. `baseline` is a `Rate(passes, n)` with whole numbers `0 <= passes <= n` and
        `n >= 1` that fit finite double-precision numbers, or the call raises a `ValueError`.
        """
        __tracebackhide__ = True
        passes = whole_number(baseline.passes) if isinstance(baseline, Rate) else None
        n = whole_number(baseline.n) if isinstance(baseline, Rate) else None
        if passes is None or n is None or not 0 <= passes <= n or n < 1 or exceeds_doubles(n):
            raise ValueError(
                f"rate {describe_value(self.name)}: baseline must be Rate(passes, n) with "
                "integers 0 <= passes <= n and n >= 1 that fit finite numbers, "
                f"got {describe_value(baseline)}"
            )
        return NotWorseCheck(
            name=self.name, where=self.where, over=self.over, baseline=Rate(passes, n)
        )


def rate(
    name: str,
    *,
    where: CasePredicate | None = None,
    over: Literal["cases", "trials"] | None = "cases",
) -> RateBuilder:
    """A pass-rate check: `rate("billing", where=tag("billing")).at_least(0.95)`.

    `over="cases"` (the default) is the rate of passing cases. `over="trials"` is the rate of
    passing trials over all counted trials; it needs a fixed number of trials, so a definition
    with `early_stop=True` and more than one trial refuses the check. `None` for `over` or `where`
    counts as not given. Raises a `ValueError` when `over` is neither of the two. The result is not
    a check yet: call `at_least(threshold)` or `not_worse_than(baseline)` on it, or the run
    refuses it (`checks[0].evaluate must be a function`).
    """
    __tracebackhide__ = True
    if not isinstance(name, str) or name == "":
        raise TypeError(f"rate: name must be a non-empty string, got {describe_value(name)}")
    if where is not None:
        require_plain_function("rate: where", where)
    if over is None:
        over = "cases"
    if over not in ("cases", "trials"):
        raise ValueError(
            f"rate {describe_value(name)}: over must be 'cases' or 'trials', "
            f"got {describe_value(over)}"
        )
    return RateBuilder(name=name, where=where, over=over)


def counts_trials(check: object) -> bool:
    """Whether the check is a `rate(...)` check with `over="trials"`, which needs fixed trials."""
    return isinstance(check, RateCheck | NotWorseCheck) and check.over == "trials"


def evaluate_check(
    check: SetCheck,
    cases: Sequence[EvalCase[Any, Any]],
    results: Mapping[str, CaseResult],
    partial_checks: PartialChecks,
    trials: int,
) -> CheckResult:
    """Runs one check over the cases that it covers.

    A check never passes or fails over a subset: when a covered case did not run in this process,
    the outcome is `skip` (or `fail` with `partial_checks="fail"`). A `where` that raises, and an
    `evaluate` that raises an infrastructure error, end the check in `error`. An `evaluate` that
    raises any other error fails the check, and the message of the error is its reason.
    """
    try:
        return _decide(check, cases, results, partial_checks, trials)
    except (Exception, asyncio.CancelledError) as error:
        return CheckResult(
            name=check.name,
            outcome="error",
            reason=f"the check threw: {to_error_info(error).message}",
            error_class="misuse" if is_misuse(error) else "infrastructure",
        )


def skipped_while_running(
    cases: Sequence[CaseResult],
    checks: Sequence[CheckResult],
    dataset: Sequence[EvalCase[Any, Any]],
) -> tuple[list[CaseResult], int] | None:
    """Cases without a skip mark that skipped while running, if a set check skipped as partial.

    Missing results are runner selections, not runtime skips. Dataset skip marks are deliberate.
    Return the skipped cases and the number of cases with results that could have run.
    """
    ids: set[str] = set()
    unscoped_partial = False
    for check in checks:
        if check.outcome != "skip" or not (check.reason or "").startswith("partial:"):
            continue
        # Public check results retain the partial marker without core's coverage bookkeeping.
        if check._runtime_skips is None:
            if check._incomplete_trials is not None:
                continue
            unscoped_partial = True
            break
        ids.update(check._runtime_skips)
    if not unscoped_partial and not ids:
        return None
    marked = {case.id for case in dataset if case.skip is not None}
    counted = [case for case in cases if case.case_id not in marked]
    skipped = [
        case
        for case in counted
        if case.outcome == "skip" and (unscoped_partial or case.case_id in ids)
    ]
    return (skipped, len(counted)) if skipped else None


def _evaluate(check: SetCheck, counted: Sequence[CaseResult]) -> CheckResult:
    """Calls `evaluate`. An error that is no infrastructure problem is the verdict of the check."""
    # The built-in rate checks only count outcomes. Custom checks get detached evidence.
    rows = counted if type(check) in (RateCheck, NotWorseCheck) else detach(counted)
    try:
        result = plain_result(f'check "{check.name}".evaluate', check.evaluate(rows))
    except (Exception, asyncio.CancelledError) as error:
        if error_class(error) == "error":
            raise
        return CheckResult(name=check.name, outcome="fail", reason=error_message(error))
    return _check_result(check, result)


def _decide(
    check: SetCheck,
    cases: Sequence[EvalCase[Any, Any]],
    results: Mapping[str, CaseResult],
    partial_checks: PartialChecks,
    trials: int,
) -> CheckResult:
    name = check.name
    where: CasePredicate | None = getattr(check, "where", None)
    # Cases marked `skip` in the dataset are left out by design, so they never make a check partial.
    try:
        covered = [
            case
            for case in cases
            if case.skip is None
            and (where is None or bool(plain_result(f'check "{name}".where', where(case))))
        ]
    except (Exception, asyncio.CancelledError) as error:
        return CheckResult(
            name=name,
            outcome="error",
            error_class="misuse",
            reason=f"the check threw: {to_error_info(error).message}",
        )
    if not covered:
        return CheckResult(
            name=name, outcome="error", error_class="misuse", reason="no cases match"
        )

    ran = [
        result
        for c in covered
        if (result := results.get(c.id)) is not None and result.outcome != "skip"
    ]
    case_partial = len(ran) < len(covered)
    if not case_partial:
        errored = sum(1 for r in ran if r.outcome == "error")
        if errored > 0:
            return CheckResult(
                name=name, outcome="error", reason=f"{errored} of {len(ran)} cases errored"
            )

    counted = [r for r in ran if r.outcome in ("pass", "fail")]
    sample = _incomplete_trial_sample(counted, trials) if counts_trials(check) else None
    if case_partial:
        return CheckResult(
            name=name,
            outcome=partial_checks,
            reason=f"partial: {len(ran)} of {len(covered)} cases ran",
            _incomplete_trials=sample,
            _runtime_skips=tuple(
                c.id
                for c in covered
                if (r := results.get(c.id)) is not None and r.outcome == "skip"
            ),
            _covered_cases=tuple(c.id for c in covered),
            _missing_cases=tuple(c.id for c in covered if c.id not in results),
        )

    if sample is not None:
        observed, requested = sample
        return CheckResult(
            name=name,
            outcome=partial_checks,
            reason=trial_sample_reason(observed, requested),
            data={"observed": observed, "requested": requested},
            _incomplete_trials=sample,
        )

    return (
        _evaluate(check, counted)
        if counted
        else CheckResult(name=name, outcome="skip", reason="every covered case is xfail or xpass")
    )


def _incomplete_trial_sample(counted: Sequence[CaseResult], trials: int) -> tuple[int, int] | None:
    requested = len(counted) * trials
    if exceeds_doubles(requested):
        raise misuse(
            ValueError(
                f"trial-rate requested count for {len(counted)} cases with trials "
                f"{describe_value(trials)} exceeds the finite-double range; "
                "use fewer cases or trials"
            )
        )
    if any(r.passes + r.failures < trials for r in counted):
        return sum(r.passes + r.failures for r in counted), requested
    return None


def trial_sample_reason(observed: int, requested: int) -> str:
    return f"partial: {js_number(observed)} of {js_number(requested)} trials ran"


def _check_result(check: SetCheck, result: object) -> CheckResult:
    """The outcome of a check from what `evaluate` returned.

    A result that is not a valid score ends in `error`, and the reason names the check. The result
    keeps only `value`, `reason` and `data`.
    """
    parsed = parse_score(result, "finite")
    if isinstance(parsed, str):
        return CheckResult(
            name=check.name,
            outcome="error",
            error_class="misuse",
            reason=f'check "{check.name}" returned {parsed}',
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
    return f"{to_fixed(fraction * 100, 1)}%"
