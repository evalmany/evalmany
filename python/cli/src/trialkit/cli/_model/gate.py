"""The regression rule: which changes between two runs make an eval regress, and when `compare`
fails. The README of the command line lists the conditions."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from trialkit.cli._format import policy_value_text
from trialkit.cli._history.types import CaseRecord, HistoryRun, RunPolicy
from trialkit.cli._model.changes import policy_changes
from trialkit.cli._model.types import (
    CaseFlip,
    CheckFlip,
    CompareOptions,
    Comparison,
    GateRule,
    NotCompared,
    PassRateChanges,
    Regression,
)
from trialkit.cli._rates import stops_early
from trialkit.cli._util import names_order

_DEFAULT_FLIPS = ["regression"]


def fails_cost_limit(cost: float | None, limit: float | None) -> bool:
    """Unknown cost fails an enabled limit; equality is allowed."""
    return limit is not None and (cost is None or cost > limit)


def head_stopped(series: NotCompared) -> bool:
    """True when the head run of a series that was not compared did not run all its cases: no head
    run completed, the head run stopped early, or it has fewer case results than its dataset."""
    return series["head"] == "incomplete" or "headStoppedBy" in series or "headPartial" in series


def unpaired_regression(series: NotCompared) -> bool:
    """Gate reasons for a series that has no paired completed runs."""
    comparison = series.get("comparison")
    return (
        head_stopped(series)
        or "cost" in series
        or series.get("noComparableCases", False)
        or (comparison is not None and comparison["regression"] is not None)
        or (
            series["base"] == "completed"
            and series["head"] == "none"
            and not series.get("baseNoVerdicts", False)
            and not series.get("allowedRemoval", False)
        )
    )


def gate_failure(
    comparison: Comparison, *, fail_on_regression: bool, missing_base: bool
) -> str | None:
    """Why `trialkit compare` exits with code 1 after it wrote the comparison, or `None`.

    `regression`: a cost limit failed; with `fail_on_regression`, an eval regressed; or a head run
    did not run all its cases and no case was compared. `nothing compared`: no series was compared,
    and the base was not allowed to be missing.
    """
    evals, not_compared = comparison["evals"], comparison["notCompared"]
    cost_failed = any(
        item["regression"] is not None and "cost" in item["regression"] for item in evals
    ) or any("cost" in series for series in not_compared)
    compared = any(item["cases"]["compared"] > len(item["cases"]["uncounted"]) for item in evals)
    stopped = any(
        item["regression"] is not None
        and (item["regression"]["stoppedEarly"] or "partial" in item["regression"])
        for item in evals
    ) or any(head_stopped(series) for series in not_compared)
    if (
        cost_failed
        or (fail_on_regression and comparison["regressed"])
        or (not compared and stopped)
    ):
        return "regression"
    only_removals = bool(not_compared) and all(
        series.get("allowedRemoval") is True for series in not_compared
    )
    if not evals and not missing_base and not only_removals:
        return "nothing compared"
    return None


def trial_rate_fell(rates: PassRateChanges) -> bool:
    """True when the whole 95% interval of the change of the overall trial pass rate is below 0, so
    the rate fell. False when the interval includes 0, when a side has no counted trial, and when
    the two trial pass rates do not compare (`trial_rates_apart`)."""
    change = rates["trials"]["change"]
    return change is not None and change["high"] < 0


def trial_rates_apart(base: RunPolicy, head: RunPolicy) -> str | None:
    """Why the trial pass rates of two runs do not compare, or `None` when they do.

    A run that stops early gives each case the trials that it ran before its verdict was decided,
    so its pooled trial pass rate weights the cases by how long they ran, and that weight depends
    on `trials`, `verdict` and `earlyStop`. The rates compare when neither run stops early, or when
    both have the same three fields: an unchanged system then weights its cases alike.
    `errorRetries` adds trials only after an error, which does not count, so it does not matter.
    """
    if not (stops_early(base) or stops_early(head)):
        return None
    changed = [item for item in policy_changes(base, head) if item["field"] != "errorRetries"]
    if not changed:
        return None
    fields = ", ".join(
        f"{item['field']} {policy_value_text(item['previous'])} → "
        f"{policy_value_text(item['latest'])}"
        for item in changed
    )
    return (
        f"the trial policy differs ({fields}), and a run with early stop weights its trial pass "
        "rate toward the cases that ran more trials"
    )


def resolve_gate(options: CompareOptions) -> GateRule:
    """The rule from the options of a comparison, with the defaults filled in."""
    flips = options.gate_flips
    rule: GateRule = {
        "flips": _DEFAULT_FLIPS if flips is None else flips,
        "rate": options.gate_rate,
    }
    if options.max_cost is not None:
        rule["maxCost"] = options.max_cost
    return rule


def change_kind(base: str, head: str) -> str:
    """How an outcome changed. `regression`: pass to fail or error. `improvement`: fail or error to
    pass. `change`: any other change."""
    if base == "pass" and head in ("fail", "error"):
        return "regression"
    if head == "pass" and base in ("fail", "error"):
        return "improvement"
    return "change"


def ended_in_error(base: CaseRecord, head: CaseRecord) -> bool:
    """True when a case that passed or failed in the base run ended in `error` in the head run.

    The pass rates leave such a case out of both sides, so only this test shows that the head run
    lost the verdict of the case.
    """
    return base["outcome"] in ("pass", "fail") and head["outcome"] == "error"


def case_flip_kind(base: CaseRecord, head: CaseRecord, rule: GateRule) -> str:
    """The kind of a case flip. A case that changed from pass to fail or error is a `regression`
    when the rule covers it. A case that passed or failed and ended in `error` is `errored` when
    the rule does not cover it, and a case that changed from pass to fail is `flipped` then."""
    kind = change_kind(base["outcome"], head["outcome"])
    if kind == "regression" and _covers(rule["flips"], base, head):
        return "regression"
    if ended_in_error(base, head):
        return "errored"
    return "flipped" if kind == "regression" else kind


def _covers(flips: str | Sequence[str], base: CaseRecord, head: CaseRecord) -> bool:
    """True when the rule covers the case: it has one of the tags in the base run or in the head
    run."""
    if flips == "all":
        return True
    if flips == "none":
        return False
    return any(tag in flips for tag in [*base["tags"], *head["tags"]])


def input_differs(base: CaseRecord, head: CaseRecord) -> bool:
    """A changed recorded input is not comparable; a missing hash gives no proof of a change."""
    base_hash, head_hash = base.get("inputHash"), head.get("inputHash")
    return base_hash is not None and head_hash is not None and base_hash != head_hash


def removed_cases(base: HistoryRun, head: HistoryRun, rule: GateRule) -> list[str]:
    """Gated base verdicts absent in head or replaced by skip, xfail or xpass for the same input."""
    present = {record["caseId"]: record for record in head["cases"]}
    removed: list[str] = []
    for record in base["cases"]:
        if record["outcome"] not in ("pass", "fail"):
            continue
        after = present.get(record["caseId"])
        if after is not None and input_differs(record, after):
            continue
        if not _covers(rule["flips"], record, after if after is not None else record):
            continue
        if after is None or after["outcome"] in ("skip", "xfail", "xpass"):
            removed.append(record["caseId"])
    return sorted(removed, key=names_order)


def lost_checks(base: HistoryRun, head: HistoryRun) -> list[str]:
    """Set checks with a base verdict which are absent or no longer have a head verdict."""
    present = {check["name"]: check for check in head["checks"]}
    lost: list[str] = []
    for check in base["checks"]:
        if check["outcome"] not in ("pass", "fail"):
            continue
        after = present.get(check["name"])
        if after is None or after["outcome"] in ("skip", "error"):
            lost.append(check["name"])
    return lost


def partial_run(run: Mapping[str, Any]) -> dict[str, int] | None:
    """A completed run can still lack cases, for example after a runner name filter."""
    ran, size = len(run["cases"]), run["dataset"]["size"]
    return {"ran": ran, "size": size} if ran < size else None


def regression_of(
    evaluation: Mapping[str, Any], base: HistoryRun, head: HistoryRun, rule: GateRule
) -> Regression | None:
    """Why the eval regressed, or `None`.

    The reasons: a case that the rule covers changed from pass to fail or error; a case that passed
    or failed in the base run ended in `error` in the head run, whatever its tags; a set check
    changed from pass to fail or error; the rule counts the trial pass rate and its 95% interval is
    below 0; a gated case with a verdict was removed; or head stopped early or has fewer case
    results than its recorded dataset size.
    """
    flips: Sequence[CaseFlip] = evaluation["flips"]
    check_flips: Sequence[CheckFlip] = evaluation["checkFlips"]
    removed = removed_cases(base, head, rule)
    missing_checks = lost_checks(base, head)
    cases = [item["caseId"] for item in flips if item["kind"] == "regression"]
    errored = sorted(
        (item["caseId"] for item in flips if ended_in_error(item["base"], item["head"])),
        key=names_order,
    )
    checks = sorted(
        dict.fromkeys(
            [
                *(item["name"] for item in check_flips if item["kind"] == "regression"),
                *missing_checks,
            ]
        ),
        key=names_order,
    )
    rate_fell = rule["rate"] and trial_rate_fell(evaluation["rates"])
    stopped_early = "stoppedBy" in head
    partial = partial_run(head)
    max_cost = rule.get("maxCost")
    cost = (
        {"limit": max_cost, "actual": head["cost"]}
        if max_cost is not None and fails_cost_limit(head["cost"], max_cost)
        else None
    )
    regressed = (
        cases or errored or removed or checks or rate_fell or stopped_early or partial or cost
    )
    if not regressed:
        return None
    result: dict[str, Any] = {
        "cases": cases,
        "errored": errored,
        "checks": checks,
        "trialPassRate": rate_fell,
        "stoppedEarly": stopped_early,
    }
    if removed:
        result["removed"] = list(removed)
    if partial is not None:
        result["partial"] = partial
    if cost is not None:
        result["cost"] = cost
    return result  # type: ignore[return-value]
