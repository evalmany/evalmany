"""Set checks: a pass rate or a mean score over many cases, and when a check can run."""

from __future__ import annotations

import asyncio
import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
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
        _require_threshold("rate", self.name, threshold)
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


@dataclass(frozen=True, slots=True)
class MeanCheck:
    """A mean-score check. Make one with `mean(...).at_least(threshold)`."""

    name: str
    where: CasePredicate | None
    scorer: str
    threshold: float

    def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
        average, n = _mean_score(self.name, self.scorer, results)
        return ScoreValue(
            value=average,
            passed=average >= self.threshold - _MEAN_TOLERANCE,
            reason=(
                f"mean {self.scorer} {_percent(average)} (n={n}); "
                f"needs ≥ {_percent(self.threshold)}"
            ),
            data={"mean": average, "n": n, "threshold": self.threshold},
        )


@dataclass(frozen=True, slots=True)
class MeanBuilder:
    """What `mean(...)` returns. Call `at_least(threshold)`."""

    name: str
    where: CasePredicate | None
    scorer: str

    def at_least(self, threshold: float) -> MeanCheck:
        """The check passes when the mean score is at least `threshold`, from 0 to 1."""
        __tracebackhide__ = True
        _require_threshold("mean", self.name, threshold)
        return MeanCheck(name=self.name, where=self.where, scorer=self.scorer, threshold=threshold)


def mean(name: str, *, scorer: str, where: CasePredicate | None = None) -> MeanBuilder:
    """A check on the mean score of one scorer: `mean("tone", scorer="quality").at_least(0.8)`.

    It averages the `value` of the scorer named `scorer` over the pass and fail trials of the
    covered cases. Like a trial rate, it needs fixed trials: a definition with `early_stop=True`
    and more than one trial refuses it. It ends in `error` when a counted trial has no score from
    the scorer, for example after a wrong scorer name. `None` for `where` counts as not given.
    The result is not a check yet: call `at_least(threshold)` on it.
    """
    __tracebackhide__ = True
    for option, value in (("name", name), ("scorer", scorer)):
        if not isinstance(value, str) or value == "":
            raise TypeError(
                f"mean: {option} must be a non-empty string, got {describe_value(value)}"
            )
    if where is not None:
        require_plain_function("mean: where", where)
    return MeanBuilder(name=name, where=where, scorer=scorer)


# A mean that differs from its threshold by no more than this passes: summing rounds.
_MEAN_TOLERANCE = 1e-12


def _no_trial_to_average(name: str) -> str:
    return f"mean {describe_value(name)}: no counted trial to average"


def _mean_score(name: str, scorer: str, results: Sequence[CaseResult]) -> tuple[float, int]:
    """The mean of the scores of one scorer over the pass and fail trials of the results.

    Raises a misuse error when there is no such trial, or when a trial has no score from the scorer.
    """
    total = 0.0
    n = trials = unscored = 0
    for result in results:
        for trial in result.trials:
            if trial.outcome == "error":
                continue
            trials += 1
            values = [score.value for score in trial.scores if score.name == scorer]
            unscored += not values
            for value in values:
                total += value
                n += 1
    if trials == 0:
        raise misuse(ValueError(_no_trial_to_average(name)))
    if unscored:
        raise misuse(
            ValueError(
                f"mean {describe_value(name)}: {js_number(unscored)} of {js_number(trials)} "
                f"counted trials have no score from scorer {describe_value(scorer)}; check the "
                "scorer name and that every trial ran the scorer"
            )
        )
    return total / n, n


def fixed_trials_label(check: object) -> str | None:
    """The words that describe a check that counts trials and needs fixed trials, else `None`."""
    if isinstance(check, MeanCheck):
        return "mean"
    if isinstance(check, RateCheck | NotWorseCheck) and check.over == "trials":
        return "over 'trials'"
    return None


def _require_threshold(kind: str, name: str, threshold: object) -> None:
    __tracebackhide__ = True
    if (
        isinstance(threshold, bool)
        or not isinstance(threshold, int | float)
        or not 0 <= threshold <= 1
    ):
        raise ValueError(
            f"{kind} {describe_value(name)}: threshold must be from 0 to 1, "
            f"got {describe_value(threshold)}"
        )


@dataclass(frozen=True, slots=True)
class CheckCoverage:
    """Unordered unions built by the checks, before projecting them in dataset order."""

    partial_checks: PartialChecks
    requested_trials: int
    skipped: set[str] = field(default_factory=set)
    covered: set[str] = field(default_factory=set)
    missing: set[str] = field(default_factory=set)
    trials: list[tuple[str, int, int]] = field(default_factory=list)

    def in_dataset_order(
        self,
        registered: Sequence[EvalCase[Any, Any]],
        results: Mapping[str, CaseResult],
    ) -> tuple[tuple[CaseResult, ...], CloseCoverage]:
        cases: list[CaseResult] = []
        skipped: list[tuple[str, str | None]] = []
        covered: list[str] = []
        missing: list[str] = []
        counted = 0
        for row in registered:
            case_id = row.id
            if case_id in self.covered:
                covered.append(case_id)
            if case_id in self.missing:
                missing.append(case_id)
            result = results.get(case_id)
            if result is None:
                continue
            cases.append(result)
            if row.skip is None:
                counted += 1
            if case_id in self.skipped:
                skipped.append((case_id, result.reason))
        return tuple(cases), CloseCoverage(
            counted, tuple(skipped), tuple(self.trials), tuple(covered), tuple(missing)
        )


@dataclass(frozen=True, slots=True)
class CloseCoverage:
    counted: int = 0
    skipped: tuple[tuple[str, str | None], ...] = ()
    trials: tuple[tuple[str, int, int], ...] = ()
    covered: tuple[str, ...] = ()
    missing: tuple[str, ...] = ()


def evaluate_check(
    check: SetCheck,
    cases: Sequence[EvalCase[Any, Any]],
    results: Mapping[str, CaseResult],
    coverage: CheckCoverage,
    case_view: Callable[[EvalCase[Any, Any]], EvalCase[Any, Any]],
) -> CheckResult:
    """Runs one check over the cases that it covers.

    A check never passes or fails over a subset: when a covered case did not run in this process,
    the outcome is `skip` (or `fail` with `partial_checks="fail"`). A `where` that raises, and an
    `evaluate` that raises an infrastructure error, end the check in `error`. An `evaluate` that
    raises any other error fails the check, and the message of the error is its reason.
    """
    try:
        return _decide(check, cases, results, coverage, case_view)
    except (Exception, asyncio.CancelledError) as error:
        return CheckResult(
            name=check.name,
            outcome="error",
            reason=f"the check threw: {to_error_info(error).message}",
            error_class="misuse" if is_misuse(error) else "infrastructure",
        )


def _evaluate(check: SetCheck, counted: Sequence[CaseResult]) -> CheckResult:
    """Calls `evaluate`. An error that is no infrastructure problem is the verdict of the check."""
    # The built-in rate checks only count outcomes. Custom checks get detached evidence.
    rows = counted if type(check) in (RateCheck, NotWorseCheck, MeanCheck) else detach(counted)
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
    coverage: CheckCoverage,
    case_view: Callable[[EvalCase[Any, Any]], EvalCase[Any, Any]],
) -> CheckResult:
    name = check.name
    where: CasePredicate | None = getattr(check, "where", None)
    partial_checks, trials = coverage.partial_checks, coverage.requested_trials
    counted: list[CaseResult] = []
    covered_ids: list[str] = []
    skipped: list[str] = []
    missing: list[str] = []
    covered = ran = errored = observed = 0
    short = False
    collect = partial_checks == "skip"
    try:
        for case in cases:
            if case.skip is not None or (
                where is not None
                and not plain_result(f'check "{name}".where', where(case_view(case)))
            ):
                continue
            covered += 1
            if collect:
                covered_ids.append(case.id)
            result = results.get(case.id)
            if result is None or result.outcome == "skip":
                if collect:
                    (missing if result is None else skipped).append(case.id)
                continue
            ran += 1
            errored += result.outcome == "error"
            if result.outcome in ("pass", "fail"):
                counted.append(result)
                n = result.passes + result.failures
                observed += n
                short = short or n < trials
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

    case_partial = ran < covered
    if (verdict := _without_evidence(check, counted, covered, ran, errored)) is not None:
        return verdict

    sample = (
        _trial_sample(len(counted), trials, observed, short=short)
        if fixed_trials_label(check) is not None
        else None
    )
    if sample is not None and collect:
        coverage.trials.append((name, *sample))
    if case_partial:
        coverage.skipped.update(skipped)
        coverage.covered.update(covered_ids)
        coverage.missing.update(missing)
        return CheckResult(
            name=name, outcome=partial_checks, reason=f"partial: {ran} of {covered} cases ran"
        )

    if sample is not None:
        observed, requested = sample
        return CheckResult(
            name=name,
            outcome=partial_checks,
            reason=trial_sample_reason(observed, requested),
            data={"observed": observed, "requested": requested},
        )

    return (
        _evaluate(check, counted)
        if counted
        else CheckResult(name=name, outcome="skip", reason="every covered case is xfail or xpass")
    )


def _without_evidence(
    check: SetCheck, counted: Sequence[CaseResult], covered: int, ran: int, errored: int
) -> CheckResult | None:
    """The `error` of a check with nothing to evaluate, or `None`.

    That is every covered case erroring, or a `mean(...)` check with no counted trial: a mean
    never ends in `skip` or a partial outcome over no evidence.
    """
    name = check.name
    if ran == covered and errored:
        return CheckResult(name=name, outcome="error", reason=f"{errored} of {ran} cases errored")
    if not counted and isinstance(check, MeanCheck):
        return CheckResult(
            name=name,
            outcome="error",
            error_class="misuse",
            reason=_no_trial_to_average(name),
        )
    return None


def _trial_sample(
    counted: int, trials: int, observed: int, *, short: bool
) -> tuple[int, int] | None:
    requested = counted * trials
    if exceeds_doubles(requested):
        raise misuse(
            ValueError(
                f"trial-rate requested count for {counted} cases with trials "
                f"{describe_value(trials)} exceeds the finite-double range; "
                "use fewer cases or trials"
            )
        )
    return (observed, requested) if short else None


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
