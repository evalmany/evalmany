"""The summary of a history for the report: runs grouped by eval and series, histograms over the
completed runs, and the cases that changed outcome."""

from __future__ import annotations

import math
import sys
from collections import deque
from collections.abc import Sequence
from typing import Any, cast

from trialkit.cli._format import eval_text
from trialkit.cli._history.types import CaseRecord, HistoryRun
from trialkit.cli._model._counts import add_counts, in_context
from trialkit.cli._model.changes import label_changes, policy_changes
from trialkit.cli._model.series import group_series
from trialkit.cli._model.types import (
    Flips,
    HistorySummary,
    SeriesRun,
    SeriesSummary,
    SummaryOptions,
)
from trialkit.cli._rates import PassKBudget, counted_trials, summarize_pass_k
from trialkit.cli._time import iso_string
from trialkit.cli._util import SEPARATOR, names_order, start_order
from trialkit.core.internal import json_text, parse_time
from trialkit.core.util import to_fixed

_DEFAULT_BY = ["model", "prompt"]
_CONSISTENCY_LABELS = ["0%", "(0, 25%]", "(25%, 50%]", "(50%, 75%]", "(75%, 100%)", "100%"]
_SCORE_BINS = 10
# Two relative machine epsilons of the scaled score retain decimal-boundary roundoff only.
_BIN_EPSILON = 2 * sys.float_info.epsilon


def summary_runs(summary: HistorySummary) -> list[SeriesRun]:
    """The runs of the series of a summary, in the order of the report: by eval, by series, oldest
    first."""
    return [run for item in summary["evals"] for series in item["series"] for run in series["runs"]]


def summarize_history(
    runs: Sequence[HistoryRun], options: SummaryOptions | None = None
) -> HistorySummary:
    """Groups the runs by eval and series, orders each series by start time, and selects the window
    (`since`, then `last`). For each series it computes the histograms over the completed runs in
    the window, the flips of the latest completed run, and the dataset, policy and label changes.
    """
    options = options or SummaryOptions()
    by = _DEFAULT_BY if options.by is None else options.by
    mark = options.mark if options.mark is not None else ([] if "prompt" in by else ["prompt"])
    evals: dict[str, list[HistoryRun]] = {}
    for run in runs:
        if options.eval_name is not None and run["evalName"] != options.eval_name:
            continue
        evals.setdefault(run["evalName"], []).append(run)
    budget = PassKBudget()
    summaries = [
        {"name": name, "series": _summarize_eval(name, eval_runs, (by, mark), options, budget)}
        for name, eval_runs in evals.items()
    ]
    result: dict[str, Any] = {
        "by": list(by),
        "mark": list(mark),
        "since": None if options.since is None else iso_string(options.since),
        "last": options.last,
    }
    if options.k is not None:
        result["k"] = options.k
    result["evals"] = sorted(
        (item for item in summaries if item["series"]), key=lambda item: names_order(item["name"])
    )
    return cast("HistorySummary", result)


def _summarize_eval(
    name: str,
    runs: Sequence[HistoryRun],
    grouping: tuple[Sequence[str], Sequence[str]],
    options: SummaryOptions,
    budget: PassKBudget,
) -> list[SeriesSummary]:
    by, mark = grouping
    series: list[SeriesSummary] = []
    for group in group_series(runs, lambda run: run, by):
        with in_context(eval_text(name, group.key)):
            series.append(_summarize_series(group.key, group.items, mark, options, budget))
    return sorted(
        (item for item in series if item["runs"]), key=lambda item: names_order(item["name"])
    )


def _summarize_series(
    key: list[str],
    runs: Sequence[HistoryRun],
    mark: Sequence[str],
    options: SummaryOptions,
    budget: PassKBudget,
) -> SeriesSummary:
    since, last, k = options.since, options.last, options.k
    everything = _mark_changes(sorted(runs, key=start_order), mark)
    recent = (
        everything
        if since is None
        else [run for run in everything if (parse_time(run["time"]) or 0) >= since]
    )
    window = recent if last is None else recent[-last:]
    completed = [run for run in window if run["completed"]]
    latest = completed[-1] if completed else None
    series: dict[str, Any] = {
        "key": key,
        "name": "all" if not key else SEPARATOR.join(key),
        "runs": window,
        "caseConsistency": _case_consistency(completed),
        "scoreDistributions": _score_distributions(completed),
        "flips": _flips(everything, latest),
    }
    if latest is not None and "pairwise" in latest:
        series["pairwise"] = latest["pairwise"]
    if k is not None and latest is not None:
        series["passK"] = [summarize_pass_k(latest, value, budget) for value in k]
    return cast("SeriesSummary", series)


def _mark_changes(runs: Sequence[HistoryRun], mark: Sequence[str]) -> list[SeriesRun]:
    """Compares each completed run with the previous completed run: the dataset hash, the trial
    policy and the marked labels."""
    previous: HistoryRun | None = None
    marked: list[SeriesRun] = []
    for run in runs:
        before = previous if run["completed"] else None
        if run["completed"]:
            previous = run
        if before is None:
            changes: dict[str, Any] = {
                "datasetChanged": False,
                "policyChanges": [],
                "labelChanges": [],
            }
        else:
            changes = {
                "datasetChanged": run["dataset"]["hash"] != before["dataset"]["hash"],
                "policyChanges": policy_changes(before["policy"], run["policy"]),
                "labelChanges": label_changes(before["labels"], run["labels"], mark),
            }
        reported = {key: value for key, value in run.items() if key != "metricCaseIds"}
        marked.append(cast("SeriesRun", {**reported, **changes}))
    return marked


def _case_key(record: CaseRecord, states: dict[str, tuple[str | None, int]]) -> tuple[str, int]:
    known, generation = states.get(record["caseId"], (record.get("inputHash"), 0))
    current = record.get("inputHash")
    if current is not None:
        if known is not None and known != current:
            generation += 1
        known = current
    states[record["caseId"]] = known, generation
    return record["caseId"], generation


def _case_consistency(runs: Sequence[SeriesRun]) -> list[dict[str, Any]]:
    """Per case, `Σ passes / Σ (passes + failures)` over the runs, counted in 6 bins."""
    trials: dict[tuple[str, int], tuple[int, int]] = {}
    identities: dict[str, tuple[str | None, int]] = {}
    for run in runs:
        for record in run["cases"]:
            quoted = json_text(record["caseId"])
            key = _case_key(record, identities)
            passes, n = trials.get(key, (0, 0))
            trials[key] = (
                add_counts(f"passes of case {quoted}", passes, record["passes"]),
                add_counts(f"counted trials of case {quoted}", n, counted_trials(record)),
            )
    counts = [0] * len(_CONSISTENCY_LABELS)
    for passes, n in trials.values():
        if n == 0:
            continue
        counts[_consistency_bin(passes, n)] += 1
    return [
        {"label": label, "count": count}
        for label, count in zip(_CONSISTENCY_LABELS, counts, strict=True)
    ]


def _consistency_bin(passes: int, n: int) -> int:
    """The bin of the rate `passes / n`, in integer arithmetic so that 1/4 is exactly 25%. The test
    `4 * passes <= 3 * n` is `passes <= 3 * (n - passes)`, as in the TypeScript command line, which
    stays exact up to `n = 2^53 - 1`."""
    if passes == 0:
        return 0
    if passes == n:
        return 5
    if 4 * passes <= n:
        return 1
    if 2 * passes <= n:
        return 2
    if passes <= 3 * (n - passes):
        return 3
    return 4


def _score_labels(counts: dict[tuple[str, str], list[int]]) -> dict[tuple[str, str], str]:
    """Escape conflicting labels, including literal names shadowed by an escaped label."""
    labels = {identity: f"{identity[0]}@{identity[1]}" for identity in counts}
    by_label: dict[str, list[tuple[str, str]]] = {}
    for identity, label in labels.items():
        by_label.setdefault(label, []).append(identity)
    pending: deque[tuple[str, str]] = deque()
    escaped: set[tuple[str, str]] = set()
    for matches in by_label.values():
        if len(matches) > 1:
            pending.extend(matches)
            escaped.update(matches)
    while pending:
        identity = pending.popleft()
        name = identity[0].replace("%", "%25").replace("@", "%40")
        version = identity[1].replace("%", "%25").replace("@", "%40")
        label = f"{name}@{version}"
        labels[identity] = label
        for other in by_label.get(label, []):
            if other not in escaped:
                escaped.add(other)
                pending.append(other)
    return labels


def _score_distributions(runs: Sequence[SeriesRun]) -> list[dict[str, Any]]:
    """Per scorer, its score values over the runs, in 10 bins: [0, 0.1), [0.1, 0.2), …, [0.9, 1]."""
    counts: dict[tuple[str, str], list[int]] = {}
    for run in runs:
        for name, versions in run["scores"].items():
            for version, values in versions.items():
                identity = (name, version)
                if identity not in counts:
                    counts[identity] = [0] * _SCORE_BINS
                bins = counts[identity]
                for value in values:
                    scaled = value * _SCORE_BINS
                    index = min(_SCORE_BINS - 1, math.floor(scaled + _BIN_EPSILON * max(1, scaled)))
                    bins[index] += 1
    labels = _score_labels(counts)
    return [
        {
            "scorer": labels[identity],
            "bins": [
                {"label": _score_label(index), "count": count} for index, count in enumerate(bins)
            ],
        }
        for identity, bins in sorted(counts.items(), key=lambda item: names_order(labels[item[0]]))
    ]


def _score_label(index: int) -> str:
    low = to_fixed(index / _SCORE_BINS, 1)
    high = to_fixed((index + 1) / _SCORE_BINS, 1)
    return f"[{low}, {high}]" if index == _SCORE_BINS - 1 else f"[{low}, {high})"


def _flips(runs: Sequence[SeriesRun], latest: SeriesRun | None) -> Flips | None:
    """The cases whose outcome differs between the latest run and the completed run before it."""
    if latest is None:
        return None
    position = next(index for index, run in enumerate(runs) if run is latest)
    previous = next((run for run in reversed(runs[:position]) if run["completed"]), None)
    if previous is None:
        return None
    before = {record["caseId"]: record for record in previous["cases"]}
    input_changed = sorted(
        [
            record["caseId"]
            for record in latest["cases"]
            if (prior := before.get(record["caseId"])) is not None
            and prior.get("inputHash") is not None
            and record.get("inputHash") is not None
            and prior["inputHash"] != record["inputHash"]
        ],
        key=names_order,
    )
    changed_ids = set(input_changed)
    cases = [
        {"caseId": record["caseId"], "previous": prior, "latest": record}
        for record in latest["cases"]
        if (prior := before.get(record["caseId"])) is not None
        and record["caseId"] not in changed_ids
        and prior["outcome"] != record["outcome"]
    ]
    cases.sort(key=lambda flip: names_order(flip["caseId"]))
    result: Flips = {
        "previousRunId": previous["runId"],
        "latestRunId": latest["runId"],
        "cases": cases,
    }
    if input_changed:
        result["inputChanged"] = input_changed
    return result
