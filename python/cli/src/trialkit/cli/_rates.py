"""The pass rates of a run, with their intervals, and the pass@k and pass^k estimates.

They use the statistics of core, so the two command lines print the same numbers.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from typing import Any

from trialkit.cli._history.types import CaseRecord, HistoryRun, RateEstimate, RunPolicy
from trialkit.cli._model._counts import add_counts, sum_counts
from trialkit.core import pass_at_k, pass_hat_k, wilson
from trialkit.core.internal import json_text
from trialkit.core.stats import Rate

EARLY_STOP = "earlyStop is enabled with trials > 1; stopping depends on the outcomes"


def estimates(
    cases: Iterable[CaseRecord], *, trial_interval: bool
) -> tuple[RateEstimate | None, RateEstimate | None]:
    """The case and trial pass rates, with 95% Wilson bounds unless trial inference is suppressed.

    A case counts when it passed or failed, as `pass_rates` of core counts it, and the counts are
    added exactly. A rate is `None` when nothing counts.
    """
    verdicts = [record for record in cases if _is_verdict(record)]
    passed = sum(record["outcome"] == "pass" for record in verdicts)
    trials = Rate(
        sum_counts("trial passes", (record["passes"] for record in verdicts)),
        sum_counts("counted trials", (counted_trials(record) for record in verdicts)),
    )
    return _estimate(Rate(passed, len(verdicts))), _estimate(trials, interval=trial_interval)


def _estimate(rate: Rate, *, interval: bool = True) -> RateEstimate | None:
    if rate.n == 0:
        return None
    result: RateEstimate = {"passes": rate.passes, "n": rate.n, "rate": rate.passes / rate.n}
    if interval:
        bounds = wilson(rate.passes, rate.n)
        result["low"] = bounds.low
        result["high"] = bounds.high
    return result


def stops_early(policy: RunPolicy) -> bool:
    """True when a run stops a case once its verdict is decided: early stop with several trials.

    Its cases then run different numbers of trials, and where a case stops depends on its outcomes.
    """
    return policy["earlyStop"] and policy["trials"] > 1


def early_stop_warning(policy: RunPolicy) -> str | None:
    """Early stop weights a pooled trial rate toward cases that ran more trials."""
    if not stops_early(policy):
        return None
    return (
        "Warning: earlyStop is on with trials > 1; the trial pass rate can be biased. "
        "Use earlyStop: false for comparisons."
    )


def series_early_stop_warning(runs: Sequence[HistoryRun]) -> str | None:
    """The warning once for a series, only when a completed run contributes a trial rate."""
    for run in runs:
        if not (run["completed"] and run["trialPassRate"]):
            continue
        warning = early_stop_warning(run["policy"])
        if warning:
            return warning
    return None


def _unavailable(reason: str) -> dict[str, Any]:
    return {"passAtK": None, "passHatK": None, "status": "not computed", "reason": reason}


def _unavailable_pair(case_id: str, reason: str) -> dict[str, Any]:
    return {
        "caseId": case_id,
        "base": _unavailable(reason),
        "head": _unavailable(reason),
        "change": _unavailable(reason),
    }


def _is_verdict(record: CaseRecord) -> bool:
    return record["outcome"] in ("pass", "fail")


def counted_trials(record: CaseRecord) -> int:
    """The trials of a case that count for its rate: its passes and its failures."""
    case_id = json_text(record["caseId"])
    return add_counts(f"counted trials of case {case_id}", record["passes"], record["failures"])


_MAX_PASS_K_TERMS = 1_000_000


class PassKLimitError(Exception):
    """The requested pass-k products exceed the CLI work limit."""

    def __init__(self, k: int, case_id: str, limit: int) -> None:
        self.context: str | None = None
        super().__init__(
            f"--k {k} exceeds the {limit} product-iteration limit at case {json_text(case_id)}; "
            "reduce --k or select fewer cases"
        )


class PassKBudget:
    """Reserve the actual product iterations for one report or comparison."""

    def __init__(self, limit: int = _MAX_PASS_K_TERMS) -> None:
        self.limit = limit
        self.remaining = limit

    def reserve(self, records: Sequence[CaseRecord], k: int) -> None:
        for record in records:
            n = counted_trials(record)
            for good in (n - record["passes"], record["passes"]):
                if good < k:
                    continue
                if k > self.remaining:
                    raise PassKLimitError(k, record["caseId"], self.limit)
                self.remaining -= k


def _enough_trials(record: CaseRecord, k: int) -> bool:
    return counted_trials(record) >= k


def _case_pass_k(record: CaseRecord, k: int, *, early: bool, budget: PassKBudget) -> dict[str, Any]:
    case_id = record["caseId"]
    if early:
        return {"caseId": case_id, **_unavailable(EARLY_STOP)}
    if not _is_verdict(record):
        return {"caseId": case_id, **_unavailable(f"case outcome is {record['outcome']}")}
    if not _enough_trials(record, k):
        return {"caseId": case_id, **_unavailable("fewer than k counted trials")}
    budget.reserve([record], k)
    return {"caseId": case_id, **_pass_k_values(record, k)}


def summarize_pass_k(run: HistoryRun, k: int, budget: PassKBudget | None = None) -> dict[str, Any]:
    """The latest completed run's per-case estimates and their case-ordered mean."""
    early = stops_early(run["policy"])
    work = budget if budget is not None else PassKBudget()
    cases = [_case_pass_k(record, k, early=early, budget=work) for record in run["cases"]]
    if early:
        return {
            "k": k,
            "included": None,
            "excluded": None,
            **_unavailable(EARLY_STOP),
            "cases": cases,
        }
    included = excluded = 0
    at = hat = 0.0
    trials = 0
    for result, record in zip(cases, run["cases"], strict=True):
        if not _is_verdict(record):
            continue
        if result["passAtK"] is None or result["passHatK"] is None:
            excluded += 1
            continue
        included += 1
        trials = add_counts("counted trials", trials, counted_trials(record))
        at += result["passAtK"]
        hat += result["passHatK"]
    values = (
        _unavailable("no verdict cases have at least k counted trials")
        if included == 0
        else {"trials": trials, "passAtK": at / included, "passHatK": hat / included}
    )
    return {"k": k, "included": included, "excluded": excluded, **values, "cases": cases}


def compare_pass_k(
    pairs: Sequence[tuple[CaseRecord, CaseRecord]],
    base_policy: RunPolicy,
    head_policy: RunPolicy,
    k: int,
    budget: PassKBudget | None = None,
) -> dict[str, Any]:
    """Compares means over the same verdict cases, leaving out a pair when either side has too few
    trials."""
    early = stops_early(base_policy) or stops_early(head_policy)
    work = budget if budget is not None else PassKBudget()
    cases: list[dict[str, Any]] = []
    included = excluded = 0
    base_at = base_hat = head_at = head_hat = 0.0
    base_trials = head_trials = 0
    for base, head in pairs:
        case_id = base["caseId"]
        if early:
            cases.append(_unavailable_pair(case_id, EARLY_STOP))
            continue
        if not (_is_verdict(base) and _is_verdict(head)):
            reason = f"case outcome is {base['outcome']} in base and {head['outcome']} in head"
            cases.append(_unavailable_pair(case_id, reason))
            continue
        if not (_enough_trials(base, k) and _enough_trials(head, k)):
            excluded += 1
            reason = "fewer than k counted trials on at least one side"
            cases.append(_unavailable_pair(case_id, reason))
            continue
        work.reserve([base, head], k)
        before = _pass_k_values(base, k)
        after = _pass_k_values(head, k)
        cases.append(
            {
                "caseId": case_id,
                "base": before,
                "head": after,
                "change": {
                    "passAtK": after["passAtK"] - before["passAtK"],
                    "passHatK": after["passHatK"] - before["passHatK"],
                },
            }
        )
        included += 1
        base_trials = add_counts("counted trials", base_trials, before["trials"])
        head_trials = add_counts("counted trials", head_trials, after["trials"])
        base_at += before["passAtK"]
        base_hat += before["passHatK"]
        head_at += after["passAtK"]
        head_hat += after["passHatK"]
    if early:
        return _not_computed(k, EARLY_STOP, cases, included=None, excluded=None)
    if included == 0:
        reason = "no shared verdict cases have at least k counted trials on both sides"
        return _not_computed(k, reason, cases, included=0, excluded=excluded)
    base_values = {
        "trials": base_trials,
        "passAtK": base_at / included,
        "passHatK": base_hat / included,
    }
    head_values = {
        "trials": head_trials,
        "passAtK": head_at / included,
        "passHatK": head_hat / included,
    }
    change = {
        "passAtK": head_values["passAtK"] - base_values["passAtK"],
        "passHatK": head_values["passHatK"] - base_values["passHatK"],
    }
    return {
        "k": k,
        "included": included,
        "excluded": excluded,
        "base": base_values,
        "head": head_values,
        "change": change,
        "cases": cases,
    }


def _pass_k_values(record: CaseRecord, k: int) -> dict[str, Any]:
    n = counted_trials(record)
    return {
        "trials": n,
        "passAtK": pass_at_k(record["passes"], n, k),
        "passHatK": pass_hat_k(record["passes"], n, k),
    }


def not_computed(k: int, reason: str) -> dict[str, Any]:
    """A pass@k row that has no estimate, with the reason."""
    return _not_computed(k, reason, [], included=None, excluded=None)


def _not_computed(
    k: int, reason: str, cases: list[dict[str, Any]], *, included: int | None, excluded: int | None
) -> dict[str, Any]:
    return {
        "k": k,
        "included": included,
        "excluded": excluded,
        "base": None,
        "head": None,
        "change": None,
        "cases": cases,
        "status": "not computed",
        "reason": reason,
    }
