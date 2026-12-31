"""The comparison of two sets of runs, such as the base and a pull request.

It pairs the runs by the eval and the values of the `by` names (default: `model`; a label,
`config` or `config.<path>`). For each pair, it takes the latest completed base run and the newest
head run and compares the outcome of each case and each set check, the pass rates (overall and
per tag, over the cases that passed or failed in both runs), and what differs between the runs: the
dataset, the trial policy, the scorers, the judges, the config and the labels. A config that differs
is information, not a warning: it is what a comparison of two configs is about.

It compares a case only when both runs ran the same input: a case whose `inputHash` differs between
the two runs is listed in `cases.inputChanged`, with no flip and no rate. The README of the command
line has the regression rule.
"""

from __future__ import annotations

import json
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, cast

from evalmany.cli._format import eval_text, plural, policy_value_text
from evalmany.cli._history.case_evidence import validate_case_evidence
from evalmany.cli._history.sample import recorded_sample
from evalmany.cli._history.types import CaseRecord, HistoryRun, SampleRecord, ScorerRecord
from evalmany.cli._model._counts import UnsafeCountError, add_counts, in_context
from evalmany.cli._model.changes import label_changes, policy_changes
from evalmany.cli._model.config import (
    CONFIG,
    RunSelection,
    by_text,
    config_differences,
    config_selectors,
    select_configs,
)
from evalmany.cli._model.failures import (
    case_for_flip,
    check_for_flip,
    error_evidence,
    failure_categories,
    total_categories,
    unpaired_categories,
)
from evalmany.cli._model.gate import (
    _covers,
    case_flip_kind,
    change_kind,
    fails_cost_limit,
    failure_of,
    input_differs,
    partial_cases,
    resolve_gate,
    trial_rates_apart,
)
from evalmany.cli._model.pairwise import compare_pairwise
from evalmany.cli._model.sampling import CaseScope, sample_scope
from evalmany.cli._model.series import group_series
from evalmany.cli._model.stats import FisherBudget, FisherLimitError, fall_p_value, paired_change
from evalmany.cli._model.types import (
    CaseFlip,
    CompareOptions,
    Comparison,
    ComparisonSettings,
    Coverage,
    Difference,
    ErrorEvidence,
    EvalComparison,
    GateRule,
    NotCompared,
    PassRateChanges,
    RunRef,
)
from evalmany.cli._model.usage import changes, scoped_metrics, usage_values
from evalmany.cli._model.value import ABSENT, Value, difference
from evalmany.cli._rates import (
    EARLY_STOP,
    PassKBudget,
    PassKLimitError,
    compare_pass_k,
    counted_trials,
    estimates,
    not_computed,
    stops_early,
)
from evalmany.cli._util import SEPARATOR, names_order, start_order
from evalmany.core.internal import json_text

_DEFAULT_BY = ["model"]
_FLIP_ORDER = {"regression": 0, "errored": 1, "flipped": 2, "improvement": 3, "change": 4}
# The runs that the message of an ambiguous series lists; one more word counts the rest.
_MAX_LISTED_RUNS = 5
_JUDGE_NAMES = {
    "template": "template",
    "model": "model",
    "promptHash": "prompt hash",
    "settingsHash": "settings hash",
    "promptSource": "prompt source",
    "replyModel": "reply model",
}


class CompareError(Exception):
    """The runs cannot be compared: a side has runs that nothing tells apart, both sides chose
    one run, or a selected run recorded a run-level error."""


@dataclass(frozen=True, slots=True)
class _Pairing:
    """The runs of one eval that are in one series, on each side."""

    name: str
    key: list[str]
    # True when no run of the series has a value for any `by` name.
    unlabeled: bool
    base: list[HistoryRun]
    head: list[HistoryRun]


@dataclass(frozen=True, slots=True)
class _Latest:
    """The latest completed run of a series on one side, and how many runs the side has of it."""

    run: HistoryRun
    runs: int


@dataclass(frozen=True, slots=True)
class _TrialEvidence:
    policy_reason: str | None
    requested: tuple[int, int]
    short: dict[str, tuple[int | None, int | None]]
    complete_flips: set[str]


@dataclass(frozen=True, slots=True)
class _CasePairs:
    """The same-input pairs, verdict samples and ID lists of two completed runs."""

    evidence: _TrialEvidence
    pairs: list[tuple[CaseRecord, CaseRecord]] = field(default_factory=list)
    counted: list[tuple[CaseRecord, CaseRecord]] = field(default_factory=list)
    uncounted: list[str] = field(default_factory=list)
    input_changed: list[str] = field(default_factory=list)
    only_base: list[str] = field(default_factory=list)
    only_head: list[str] = field(default_factory=list)
    removed: list[str] = field(default_factory=list)


def _reject_run_errors(runs: Sequence[HistoryRun], side: Literal["base", "head"]) -> None:
    """A run that recorded a run-level error is no evidence for a comparison."""
    for run in runs:
        if "errorClass" in run:
            raise CompareError(
                f"{side} run {json.dumps(run['runId'], ensure_ascii=False)} is unusable "
                f"({run['errorClass']}); fix the policy, rerun, and compare paths "
                "that leave out the failed run"
            )


def compare_runs(
    base: Sequence[HistoryRun],
    head: Sequence[HistoryRun],
    options: CompareOptions | None = None,
) -> Comparison:
    """Compares two sets of runs. Raises a `CompareError` that names the runs when a side has
    several completed runs of a series and no run has a value for any `by` name: nothing tells those
    runs apart, so the latest run would stand for all of them. An empty `by` accepts unlabeled
    histories. It raises too when both sides choose the same run id: a run compared with itself
    proves no change. Supply complete histories and use `base_config` / `head_config` to select
    configs. Removal eligibility checks head before selection. Runs discarded by the caller
    are unknowable. Raises `InvalidSample` for a run whose recorded sample is not valid. Raises a
    `CompareError` too for a selected run with a run-level error (`summary.error`)."""
    options = options or CompareOptions()
    for run in (*base, *head):
        if "sample" in run:
            recorded_sample(run["sample"], run["dataset"]["size"], run["runId"])
        validate_case_evidence(run["runId"], run["cases"], run.get("sample"))
    return compare_selected(
        select_configs(base, config_selectors("compare_runs: base_config", options.base_config)),
        select_configs(head, config_selectors("compare_runs: head_config", options.head_config)),
        options,
    )


def compare_selected(
    base: RunSelection,
    head: RunSelection,
    options: ComparisonSettings,
    *,
    evidence: Literal["regression", "cost"] | None = None,
) -> Comparison:
    """CLI and model share pairing over prepared sides."""
    _reject_run_errors(base.selected, "base")
    _reject_run_errors(head.selected, "head")
    by = _DEFAULT_BY if options.by is None else options.by
    if base.selectors or head.selectors:
        by = [name for name in by if name != CONFIG]
    rule = resolve_gate(options)
    allowed = set(options.allow_removed or [])
    head_names = {run["evalName"] for run in head.of_eval} if allowed else set()
    pairings = _pair_runs(base.selected, head.selected, by)
    _reject_ambiguous_runs(pairings, by)
    evals: list[EvalComparison] = []
    not_compared: list[NotCompared] = []
    budget = PassKBudget()
    fisher: set[int] = set()
    for pairing in pairings:
        try:
            base_latest = _latest_completed(pairing.base)
            result = _compare_series(
                pairing,
                base_latest,
                rule,
                (options.k, budget, fisher),
                require_complete_evidence=evidence is not None,
            )
        except (UnsafeCountError, FisherLimitError, PassKLimitError) as error:
            if error.context is None:
                error.context = eval_text(pairing.name, pairing.key)
            raise
        if "failure" in result:
            evals.append(cast("EvalComparison", result))
        else:
            series = cast("NotCompared", result)
            if (
                series["base"] == "completed"
                and series["head"] == "none"
                and "baseStoppedBy" not in series
                and series["name"] in allowed
                and series["name"] not in head_names
            ):
                series["allowedRemoval"] = True
                series["coverage"]["accepted"] = True
            elif (
                evidence == "regression"
                and series.get("baseNoVerdicts")
                and "baseStoppedBy" not in series
                and base_latest is not None
                and base_latest.run.get("missingEvidence") == "cases"
            ):
                _reject_missing_evidence("base", base_latest.run)
            series["failureCategories"] = unpaired_categories(series)
            not_compared.append(series)
    _fill_fisher_p_values(evals, fisher)
    categories = total_categories([*evals, *not_compared])
    return {
        "coverage": _total_coverage([*evals, *not_compared], rule["minCoverage"]),
        "failureCategories": categories,
        "by": list(by),
        "gate": rule,
        "evals": evals,
        "notCompared": not_compared,
        "failed": bool(categories),
    }


def _fisher_flips(series: EvalComparison, eligible: set[int]) -> Iterator[CaseFlip]:
    for flip in series["flips"]:
        if id(flip) in eligible:
            yield flip


def _fill_fisher_p_values(evals: Sequence[EvalComparison], eligible: set[int]) -> None:
    budget = FisherBudget()
    for series in evals:
        context = eval_text(series["name"], series["key"])
        with in_context(context):
            for flip in _fisher_flips(series, eligible):
                budget.reserve(
                    flip["base"], flip["head"], f"{context}: case {json_text(flip['caseId'])}"
                )
    for series in evals:
        for flip in _fisher_flips(series, eligible):
            flip["pValue"] = fall_p_value(flip["base"], flip["head"])


def _pair_runs(
    base: Sequence[HistoryRun], head: Sequence[HistoryRun], by: Sequence[str]
) -> list[_Pairing]:
    """The runs of both sides, grouped by eval and series, sorted by eval, then key."""
    evals: dict[str, list[tuple[str, HistoryRun]]] = {}
    for side, runs in (("base", base), ("head", head)):
        for run in runs:
            evals.setdefault(run["evalName"], []).append((side, run))
    pairings = [
        _Pairing(
            name=name,
            key=group.key,
            unlabeled=group.unlabeled,
            base=[run for side, run in group.items if side == "base"],
            head=[run for side, run in group.items if side == "head"],
        )
        for name, eval_runs in evals.items()
        for group in group_series(eval_runs, lambda item: item[1], by)
    ]
    pairings.sort(key=lambda item: (names_order(item.name), names_order(SEPARATOR.join(item.key))))
    return pairings


def _reject_ambiguous_runs(pairings: Sequence[_Pairing], by: Sequence[str]) -> None:
    """Raises when a side has several completed runs of a series in which no run has a value for
    any of the `by` labels. Nothing tells those runs apart. They may be one run for each model of a
    matrix that nobody labeled, and the latest run would stand for all of them. An empty `by` asks
    for the latest run of each eval, and a series that only one side has is not compared: neither
    is a problem."""
    if not by:
        return
    found: list[tuple[str, str, list[HistoryRun]]] = []
    for pairing in pairings:
        sides = [
            ("base", [run for run in pairing.base if run["completed"]]),
            ("head", [run for run in pairing.head if run["completed"]]),
        ]
        if not pairing.unlabeled or any(not runs for _, runs in sides):
            continue
        found.extend(
            (side, pairing.name, sorted(runs, key=start_order))
            for side, runs in sides
            if len(runs) > 1
        )
    if found:
        raise CompareError(_ambiguous_runs_message(found, by))


def _ambiguous_runs_message(
    found: Sequence[tuple[str, str, list[HistoryRun]]], by: Sequence[str]
) -> str:
    lines: list[str] = []
    for side, name, runs in found:
        listed = [f"{run['runId']} ({run['file']})" for run in runs[:_MAX_LISTED_RUNS]]
        more = len(runs) - len(listed)
        rest = f", … {more} more" if more > 0 else ""
        lines.append(
            f'- {side}, eval "{name}": {plural(len(runs), "completed run")}: '
            f"{', '.join(listed)}{rest}"
        )
    return "\n".join(
        [
            "cannot choose a run: a side has several completed runs of one eval, and no run has a "
            f"value for {by_text(by)}. The runs may be one run for each model, and the comparison "
            "would use only the latest run.",
            *lines,
            "Give each run a label that tells it apart, for example labels: { model: '<model>' }, "
            "or choose other names with --by, for example config.model. --by= pairs runs by eval "
            "alone.",
        ]
    )


def _reject_missing_evidence(side: str, run: HistoryRun) -> None:
    if "missingEvidence" in run:
        raise CompareError(
            f"{side}: coverage: RunCompleted.summary.{run['missingEvidence']} does not "
            f"match the retained outcomes in {run['file']} (run {run['runId']}); "
            "fix the result file and run compare again"
        )


def _compare_series(
    pairing: _Pairing,
    base_latest: _Latest | None,
    rule: GateRule,
    stats: tuple[Sequence[int] | None, PassKBudget, set[int]],
    *,
    require_complete_evidence: bool,
) -> dict[str, Any]:
    """The comparison of one series, or why it cannot be compared."""
    head_latest = _latest_head(pairing.head)
    if base_latest is None or head_latest is None:
        return _unpaired_series(
            pairing,
            (base_latest, head_latest),
            rule,
            stats[0],
            require_complete_evidence=require_complete_evidence,
        )
    if base_latest.run["runId"] == head_latest.run["runId"]:
        raise CompareError(
            f'cannot compare eval "{pairing.name}": base and head chose the same run id '
            f"{base_latest.run['runId']}; choose two different runs"
        )
    if require_complete_evidence:
        _reject_missing_evidence("base", base_latest.run)
        _reject_missing_evidence("head", head_latest.run)
    result = _compare_eval(pairing, base_latest, head_latest, rule, stats)
    cases = result["cases"]
    # Each pair that both runs have is counted, or it is not: a series with no counted pair has
    # nothing to compare.
    if cases["compared"] == len(cases["uncounted"]):
        series: dict[str, Any] = {
            "name": pairing.name,
            "key": pairing.key,
            "coverage": result["coverage"],
            "failureCategories": result["failureCategories"],
            "errors": result["errors"],
            "base": "completed",
            "head": "completed",
            "cases": {
                "uncounted": cases["uncounted"],
                "inputChanged": cases["inputChanged"],
                "onlyBase": cases["onlyBase"],
                "onlyHead": cases["onlyHead"],
            },
        }
        if result["coverage"]["baseline"] > 0:
            series["noComparableCases"] = True
        series["comparison"] = result
        regression = result["failure"]
        if regression is not None:
            if "cost" in regression:
                series["cost"] = regression["cost"]
            if "partial" in regression:
                series["headPartial"] = regression["partial"]
            if regression["stoppedEarly"] and "stoppedBy" in result["head"]:
                series["headStoppedBy"] = result["head"]["stoppedBy"]
            if "baseStoppedBy" in regression:
                series["baseStoppedBy"] = regression["baseStoppedBy"]
        for name in ("passK", "pairwise", "checksOnlyBase", "checksOnlyHead"):
            if name in result:
                series[name] = result[name]
        return series
    return result


def _unpaired_series(
    pairing: _Pairing,
    runs: tuple[_Latest | None, _Latest | None],
    rule: GateRule,
    k: Sequence[int] | None,
    *,
    require_complete_evidence: bool,
) -> dict[str, Any]:
    """A series that lacks a completed run on one side: nothing is compared, but the head cost and
    stop still count."""
    base_latest, head_latest = runs
    completed_head = head_latest or (_latest_completed(pairing.head) if pairing.head else None)
    if (
        require_complete_evidence
        and completed_head is not None
        and (head_latest is not None or "maxCost" in rule)
    ):
        _reject_missing_evidence("head", completed_head.run)
    cost = _unpaired_cost(pairing.head, completed_head, rule.get("maxCost"))
    latest = base_latest or head_latest
    reason = (
        EARLY_STOP
        if latest is not None and stops_early(latest.run["policy"])
        else "a completed run is missing on one side"
    )
    newest_head = max(pairing.head, key=start_order) if pairing.head else None
    head_partial, coverage, errors, sample = _unpaired_evidence(
        base_latest.run if base_latest else None,
        newest_head,
        eval_text(pairing.name, pairing.key),
        rule,
    )
    series: dict[str, Any] = {
        "name": pairing.name,
        "key": pairing.key,
        "coverage": coverage,
        **({"sample": sample} if sample is not None else {}),
        "failureCategories": [],
        "errors": errors,
        "base": _side_state(pairing.base, base_latest),
        "head": _side_state(pairing.head, head_latest),
    }
    if base_latest is not None and not pairing.head and coverage["baseline"] == 0:
        series["baseNoVerdicts"] = True
    if head_latest is None and completed_head is not None:
        series["headNewestIncomplete"] = True
    if k is not None:
        series["passK"] = [not_computed(value, reason) for value in k]
    if (base_latest and "pairwise" in base_latest.run) or (
        head_latest and "pairwise" in head_latest.run
    ):
        series["pairwise"] = compare_pairwise(
            base_latest.run.get("pairwise", []) if base_latest else [],
            head_latest.run.get("pairwise", []) if head_latest else [],
            set(),
        )
    if cost is not None:
        series["cost"] = cost
    if head_latest is not None and "stoppedBy" in head_latest.run:
        series["headStoppedBy"] = head_latest.run["stoppedBy"]
    if base_latest is not None and "stoppedBy" in base_latest.run:
        series["baseStoppedBy"] = base_latest.run["stoppedBy"]
    if head_partial is not None:
        series["headPartial"] = head_partial
    return series


def _unpaired_evidence(
    base: HistoryRun | None, head: HistoryRun | None, series: str, rule: GateRule
) -> tuple[dict[str, int] | None, Coverage, list[ErrorEvidence], SampleRecord | None]:
    """The partial count, coverage, errors and sample of a series that one side lacks."""
    scope = sample_scope(base, head, series)
    completed = head is not None and head["completed"]
    size = head["dataset"]["size"] if head is not None else 0
    head_partial = (
        partial_cases(len(scope.head), size if scope.head_size is None else scope.head_size)
        if completed
        else None
    )
    errors = error_evidence(scope.head.values(), head["checks"] if head is not None else [])
    return head_partial, _partition_cases(scope, rule, completed=completed), errors, scope.sample


def _unpaired_cost(
    head: Sequence[HistoryRun], latest: _Latest | None, limit: float | None
) -> dict[str, Any] | None:
    """An unmatched head still has to satisfy an enabled cost limit."""
    if limit is None or not head:
        return None
    if latest is not None and not fails_cost_limit(latest.run["cost"], limit):
        return None
    cost: dict[str, Any] = {"limit": limit, "actual": latest.run["cost"] if latest else None}
    if latest is not None:
        cost["runId"] = latest.run["runId"]
    return cost


def _latest_completed(runs: Sequence[HistoryRun]) -> _Latest | None:
    completed = sorted((run for run in runs if run["completed"]), key=start_order)
    return _Latest(completed[-1], len(runs)) if completed else None


def _latest_head(runs: Sequence[HistoryRun]) -> _Latest | None:
    """A newer incomplete head must not be replaced by an older completed run."""
    if not runs:
        return None
    newest = max(runs, key=start_order)
    return _Latest(newest, len(runs)) if newest["completed"] else None


def _side_state(runs: Sequence[HistoryRun], latest: _Latest | None) -> str:
    if latest is not None:
        return "completed"
    return "incomplete" if runs else "none"


def _verdict_trials(record: CaseRecord) -> int:
    return counted_trials(record) if record["outcome"] in ("pass", "fail") else 0


def _record_sampling(
    pair: tuple[CaseRecord, CaseRecord], evidence: _TrialEvidence, before: int, after: int
) -> None:
    base, head = pair
    if evidence.policy_reason is None:
        short_base = before if before < evidence.requested[0] else None
        short_head = after if after < evidence.requested[1] else None
        if short_base is not None or short_head is not None:
            evidence.short[base["caseId"]] = (short_base, short_head)
        elif base["outcome"] == "pass" and head["outcome"] == "fail":
            evidence.complete_flips.add(base["caseId"])


def _sample_reason(
    pairs: Sequence[tuple[CaseRecord, CaseRecord]], evidence: _TrialEvidence
) -> str | None:
    if evidence.policy_reason is not None or not evidence.short:
        return evidence.policy_reason
    missing: list[str] = []
    omitted = 0
    for index, side in enumerate(("base", "head")):
        for base, _ in pairs:
            measurements = evidence.short.get(base["caseId"])
            if measurements is None or (observed := measurements[index]) is None:
                continue
            if len(missing) < 8:
                missing.append(
                    f"{side} case {json_text(base['caseId'])}: "
                    f"{observed} of {evidence.requested[index]} counted trials"
                )
            else:
                omitted += 1
    if omitted:
        missing.append(f"… {omitted} more")
    return f"incomplete fixed-trial sample: {'; '.join(missing)}" if missing else None


def _compare_eval(
    pairing: _Pairing,
    base: _Latest,
    head: _Latest,
    rule: GateRule,
    work: tuple[Sequence[int] | None, PassKBudget, set[int]],
) -> dict[str, Any]:
    k, budget, fisher = work
    cases = _CasePairs(
        _TrialEvidence(
            trial_rates_apart(base.run["policy"], head.run["policy"]),
            (base.run["policy"]["trials"], head.run["policy"]["trials"]),
            {},
            set(),
        )
    )
    scope = sample_scope(base.run, head.run, eval_text(pairing.name, pairing.key))
    coverage = _partition_cases(scope, rule, cases, completed=True)
    reason = _sample_reason(cases.counted, cases.evidence)
    partial_trials = reason if cases.evidence.policy_reason is None else None
    flips = _case_flips(cases.pairs, rule, cases.evidence.complete_flips, fisher)
    rates = _rate_changes(
        cases.counted, reason, trial_interval=cases.evidence.policy_reason is None
    )
    check_flips = _set_check_flips(base.run, head.run)
    metrics = _compared_metrics(base.run, head.run, cases.counted)
    base_checks = {check["name"] for check in base.run["checks"]}
    head_checks = {check["name"] for check in head.run["checks"]}
    checks_only_base = sorted(base_checks - head_checks, key=names_order)
    checks_only_head = sorted(head_checks - base_checks, key=names_order)
    result: dict[str, Any] = {
        "name": pairing.name,
        "key": pairing.key,
        "coverage": coverage,
        "base": _run_ref(base),
        "head": _run_ref(head),
        "differences": _differences(base.run, head.run),
        "cases": {
            "compared": len(cases.pairs),
            "uncounted": cases.uncounted,
            "inputChanged": cases.input_changed,
            "onlyBase": cases.only_base,
            "onlyHead": cases.only_head,
        },
        "rates": rates,
    }
    if rates["paired"]["cases"] <= 2:
        result["rateGateDiagnostic"] = _tiny_rate_gate_diagnostic(rates["paired"]["cases"], rule)
    if k is not None:
        result["passK"] = [
            compare_pass_k(cases.pairs, base.run["policy"], head.run["policy"], value, budget)
            for value in k
        ]
    if "pairwise" in base.run or "pairwise" in head.run:
        result["pairwise"] = compare_pairwise(
            base.run.get("pairwise", []),
            head.run.get("pairwise", []),
            {record["caseId"] for record, _ in cases.pairs},
        )
    if (
        base.run["tokens"]
        or head.run["tokens"]
        or base.run["cost"] is not None
        or head.run["cost"] is not None
    ):
        result["usage"] = changes(usage_values(base.run), usage_values(head.run))
    result.update(metrics)
    result["tags"] = _tag_rates(cases.counted, cases.evidence, scope, cases.input_changed)
    result["flips"] = flips
    result["checkFlips"] = check_flips
    if checks_only_base:
        result["checksOnlyBase"] = checks_only_base
    if checks_only_head:
        result["checksOnlyHead"] = checks_only_head
    failure = failure_of(result, (base.run, head.run), rule, cases.removed, partial_trials, scope)
    errors = error_evidence(scope.head.values(), head.run["checks"])
    # Put category evidence next to coverage, in the same key order as TypeScript.
    result = {
        **{name: result[name] for name in ("name", "key", "coverage")},
        **({"sample": scope.sample} if scope.sample is not None else {}),
        "failureCategories": failure_categories(failure, errors),
        "errors": errors,
        **{
            name: value for name, value in result.items() if name not in ("name", "key", "coverage")
        },
        "failure": failure,
    }
    return result


def _compared_metrics(
    base: HistoryRun, head: HistoryRun, counted: Sequence[tuple[CaseRecord, CaseRecord]]
) -> dict[str, Any]:
    """The metric means over the cases that both runs counted, and the metrics that have no case
    ids to scope them."""
    if not counted or not (base["metrics"] or head["metrics"]):
        return {}
    cohort = {record["caseId"] for record, _ in counted}
    before, base_unattributed = scoped_metrics(base, cohort)
    after, head_unattributed = scoped_metrics(head, cohort)
    result: dict[str, Any] = {}
    metrics = changes(before, after)
    if metrics:
        result["metrics"] = metrics
    if base_unattributed or head_unattributed:
        result["unattributedMetrics"] = {"base": base_unattributed, "head": head_unattributed}
    return result


def _run_ref(latest: _Latest) -> RunRef:
    run = latest.run
    ref: dict[str, Any] = {
        "runId": run["runId"],
        "time": run["time"],
        "labels": run["labels"],
        "file": run["file"],
        "runs": latest.runs,
        "policy": run["policy"],
    }
    if "stoppedBy" in run:
        ref["stoppedBy"] = run["stoppedBy"]
    return cast("RunRef", ref)


def _tiny_rate_gate_diagnostic(cases: int, rule: GateRule) -> str:
    if cases == 0:
        return (
            "The paired rate gate was not evaluated: no comparable cases passed or failed "
            "on both sides."
        )
    limit = (
        "The paired rate gate cannot fail with at most two paired cases, "
        "even on a drop from 100% to 0%."
    )
    flips = rule["flips"]
    if flips == "all":
        return limit
    if flips == "none":
        return f"{limit} Use --gate-flips all to gate every pass-to-fail flip."
    if flips == ["regression"]:
        return f"{limit} Tag must-pass cases regression or use --gate-flips all."
    tags = ", ".join(json_text(tag) for tag in flips)
    return f"{limit} Tag must-pass cases with a configured gate tag: {tags}."


def _rate_changes(
    pairs: Sequence[tuple[CaseRecord, CaseRecord]], apart: str | None, *, trial_interval: bool
) -> PassRateChanges:
    """Descriptive rates and the paired case interval over exactly the same case set."""
    before_cases, before_trials = estimates(
        [base for base, _ in pairs], trial_interval=trial_interval
    )
    after_cases, after_trials = estimates(
        [head for _, head in pairs], trial_interval=trial_interval
    )
    return {
        "cases": {"base": before_cases, "head": after_cases, "change": None},
        "trials": {"base": before_trials, "head": after_trials, "change": None},
        "paired": paired_change(pairs, apart),
    }


def _tag_rates(
    pairs: Sequence[tuple[CaseRecord, CaseRecord]],
    evidence: _TrialEvidence,
    scope: CaseScope,
    input_changed: Sequence[str],
) -> list[dict[str, Any]]:
    """A tag compares only the cases tagged on both sides."""
    excluded = set(input_changed)
    groups: dict[str, list[tuple[CaseRecord, CaseRecord]]] = {
        tag: []
        for records in (scope.base, scope.head)
        for case in records.values()
        if case["caseId"] not in excluded
        for tag in case["tags"]
    }
    for base, head in pairs:
        before = set(base["tags"])
        after = set(head["tags"])
        for tag in before:
            group = groups.setdefault(tag, [])
            if tag in after:
                group.append((base, head))
        for tag in after:
            groups.setdefault(tag, [])
    return [
        {
            "tag": tag,
            **_rate_changes(
                groups[tag],
                _sample_reason(groups[tag], evidence),
                trial_interval=evidence.policy_reason is None,
            ),
        }
        for tag in sorted(groups, key=names_order)
    ]


def _case_flips(
    pairs: Sequence[tuple[CaseRecord, CaseRecord]],
    rule: GateRule,
    complete: set[str],
    fisher: set[int],
) -> list[dict[str, Any]]:
    """Outcome changes, before comparison-wide preflight fills descriptive Fisher tails."""
    flips: list[dict[str, Any]] = []
    for base, head in pairs:
        if base["outcome"] == head["outcome"]:
            continue
        flip: dict[str, Any] = {
            "caseId": base["caseId"],
            "kind": case_flip_kind(base, head, rule),
            "base": case_for_flip(base),
            "head": case_for_flip(head),
        }
        if base["caseId"] in complete:
            fisher.add(id(flip))
        flips.append(flip)
    flips.sort(key=lambda flip: (_FLIP_ORDER[flip["kind"]], names_order(flip["caseId"])))
    return flips


def _set_check_flips(base: HistoryRun, head: HistoryRun) -> list[dict[str, Any]]:
    """The set checks that both runs have and whose outcome differs."""
    base_checks = {record["name"]: record for record in base["checks"]}
    flips: list[dict[str, Any]] = []
    for after in head["checks"]:
        before = base_checks.get(after["name"])
        if before is None or before["outcome"] == after["outcome"]:
            continue
        flips.append(
            {
                "name": after["name"],
                "kind": change_kind(before["outcome"], after["outcome"]),
                "base": check_for_flip(before),
                "head": check_for_flip(after),
            }
        )
    flips.sort(key=lambda flip: (_FLIP_ORDER[flip["kind"]], names_order(flip["name"])))
    return flips


def _differences(base: HistoryRun, head: HistoryRun) -> list[Difference]:
    dataset: list[Difference] = []
    if base["dataset"]["hash"] != head["dataset"]["hash"]:
        dataset.append(
            {
                "kind": "dataset",
                "name": "hash",
                "base": base["dataset"]["hash"],
                "head": head["dataset"]["hash"],
            }
        )
    policy: list[Difference] = [
        {
            "kind": "policy",
            "name": item["field"],
            "base": policy_value_text(item["previous"]),
            "head": policy_value_text(item["latest"]),
        }
        for item in policy_changes(base["policy"], head["policy"])
    ]
    label_names = sorted(dict.fromkeys([*base["labels"], *head["labels"]]), key=names_order)
    labels: list[Difference] = [
        {
            "kind": "label",
            "name": item["label"],
            "base": item["previous"],
            "head": item["latest"],
        }
        for item in label_changes(base["labels"], head["labels"], label_names)
    ]
    return [
        *dataset,
        *policy,
        *_scorer_differences(base["scorers"], head["scorers"]),
        *config_differences(base, head),
        *labels,
    ]


def _scorer_differences(
    base: Sequence[ScorerRecord], head: Sequence[ScorerRecord]
) -> list[Difference]:
    """The differences between the scorers of two runs: their versions and, for judges,
    `data.judge`."""
    base_scorers = {scorer["name"]: scorer for scorer in base}
    head_scorers = {scorer["name"]: scorer for scorer in head}
    names = sorted(dict.fromkeys([*base_scorers, *head_scorers]), key=names_order)
    result: list[Difference] = []
    for name in names:
        before, after = base_scorers.get(name), head_scorers.get(name)
        result.extend(
            _values_difference(
                "scorer",
                f"{name} version",
                before["versions"] if before else [],
                after["versions"] if after else [],
            )
        )
        # A scorer that only one run has is one difference, whatever judge it uses.
        if before is None or after is None:
            continue
        for field_name, shown in _JUDGE_NAMES.items():
            result.extend(
                _values_difference(
                    "judge",
                    f"{name} {shown}",
                    cast("dict[str, list[str]]", before["judge"]).get(field_name, []),
                    cast("dict[str, list[str]]", after["judge"]).get(field_name, []),
                )
            )
    return result


def _values_difference(
    kind: str, name: str, base: Sequence[str], head: Sequence[str]
) -> list[Difference]:
    """One difference when the two sorted lists of values are not the same, else none. A list shows
    its values joined with `, `, and `-` when it is empty. When the two texts would be the same,
    each list shows as JSON: `["a, b"]` and `["a","b"]`."""
    return difference(kind, name, _list_value(base), _list_value(head))


def _list_value(items: Sequence[str]) -> Value:
    """The values that a run recorded for a scorer. An empty list is no value."""
    if not items:
        return ABSENT
    text = json_text(list(items))
    return Value(text, ", ".join(items), text)


def _partition_cases(
    scope: CaseScope, rule: GateRule, cases: _CasePairs | None = None, *, completed: bool
) -> Coverage:
    """Classify IDs once; only a paired series needs case lists and sampling evidence."""
    coverage: Coverage = {
        "baseline": 0,
        "compared": 0,
        "inputChanged": 0,
        "removed": 0,
        "added": 0,
        "uncounted": 0,
        "ratio": None,
        "accepted": False,
    }
    before, after = scope.base, scope.head

    def record_base(record: CaseRecord, other: CaseRecord | None) -> None:
        case_id = record["caseId"]
        verdict = record["outcome"] in ("pass", "fail")
        coverage["baseline"] += int(verdict)
        if other is None:
            coverage["removed"] += int(verdict)
            if cases is not None:
                cases.only_base.append(case_id)
                if verdict:
                    _record_removed(cases, record, other, rule)
            return
        if input_differs(record, other):
            coverage["inputChanged"] += int(verdict)
            if cases is not None:
                cases.input_changed.append(case_id)
            return
        base_trials = counted_trials(record) if verdict and completed else 0
        head_trials = _verdict_trials(other) if base_trials else 0
        if verdict:
            lane: Literal["compared", "uncounted"] = "compared" if head_trials else "uncounted"
            coverage[lane] += 1
        if cases is None:
            return
        pair = (record, other)
        cases.pairs.append(pair)
        if head_trials:
            cases.counted.append(pair)
            _record_sampling(pair, cases.evidence, base_trials, head_trials)
            return
        cases.uncounted.append(case_id)
        if verdict:
            _record_removed(cases, record, other, rule)

    for case_id, record in before.items():
        record_base(record, after.get(case_id))
    for case_id in after:
        if case_id in before:
            continue
        coverage["added"] += 1
        if cases is not None:
            cases.only_head.append(case_id)
    if cases is not None:
        for ids in (
            cases.only_base,
            cases.only_head,
            cases.input_changed,
            cases.uncounted,
            cases.removed,
        ):
            ids.sort(key=names_order)
    if (
        scope.base_size is not None
        and scope.sample is not None
        and len(scope.sample["ids"]) < scope.sample["total"]
    ):
        coverage["uncounted"] += scope.base_size - coverage["baseline"]
        coverage["baseline"] = scope.base_size
    ratio = coverage["compared"] / coverage["baseline"] if coverage["baseline"] else None
    coverage["ratio"] = ratio
    # Acceptance removes only intentional dataset edits from the denominator. A retained case that
    # lost its verdict (uncounted) is never an intended edit, so its series is never accepted.
    retained = coverage["baseline"] - coverage["inputChanged"] - coverage["removed"]
    coverage["accepted"] = (
        (scope.base_size is None or len(before) == scope.base_size)
        and (scope.head_size is None or len(after) == scope.head_size)
        and rule["allowDatasetChange"]
        and coverage["compared"] > 0
        and coverage["uncounted"] == 0
        and ratio is not None
        and ratio < rule["minCoverage"]
        and coverage["compared"] / retained >= rule["minCoverage"]
    )
    return coverage


def _record_removed(
    cases: _CasePairs, base: CaseRecord, head: CaseRecord | None, rule: GateRule
) -> None:
    if head is not None and head["outcome"] not in ("skip", "xfail", "xpass"):
        return
    if _covers(rule["flips"], base, head if head is not None else base):
        cases.removed.append(base["caseId"])


def _total_coverage(
    series: Sequence[EvalComparison | NotCompared], min_coverage: float
) -> Coverage:
    """Sum coverage; the total is accepted only when no series stays below the floor unaccepted."""
    total: Coverage = {
        "baseline": 0,
        "compared": 0,
        "inputChanged": 0,
        "removed": 0,
        "added": 0,
        "uncounted": 0,
        "ratio": None,
        "accepted": False,
    }
    fields: tuple[
        Literal["baseline", "compared", "inputChanged", "removed", "added", "uncounted"], ...
    ] = ("baseline", "compared", "inputChanged", "removed", "added", "uncounted")
    for item in series:
        coverage = item["coverage"]
        for key in fields:
            total[key] = add_counts(f"coverage {key}", total[key], coverage[key])
    coverages = [item["coverage"] for item in series]
    total["accepted"] = any(c["accepted"] for c in coverages) and not any(
        c["ratio"] is not None and c["ratio"] < min_coverage and not c["accepted"]
        for c in coverages
    )
    total["ratio"] = total["compared"] / total["baseline"] if total["baseline"] else None
    return total
