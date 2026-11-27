"""The facts of one eval that the Markdown report shows, as tables and text.

This is `render/rows.ts` without its HTML marks. A series name, a run time, an outcome and a rate
are plain text here, which is what the TypeScript command line writes for them in Markdown. A cell
stays a list of parts where `escape_markdown` would join the text of the parts in another way.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal

from trialkit.cli._format import (
    case_text,
    commit_text,
    eval_text,
    number_text,
    percent,
    plural,
    policy_value_text,
    rate_text,
)
from trialkit.cli._history.types import CASE_OUTCOMES, HistoryRun
from trialkit.cli._model.summary import summary_runs
from trialkit.cli._model.types import EvalSummary, HistorySummary, SeriesRun, SeriesSummary
from trialkit.cli._model.usage import judge_share_text, metric_means, series_usage
from trialkit.cli._rates import series_early_stop_warning
from trialkit.cli._render.document import Align, Inline, Span, Table
from trialkit.cli._render.limits import MAX_FLIP_ROWS, short_text
from trialkit.cli._render.pairwise import PAIRWISE_HEADERS, pairwise_cells
from trialkit.cli._time import iso_string, parse_time, time_text
from trialkit.cli._util import MISSING, js_items, js_round, label
from trialkit.core.util import to_fixed

_BLOCKS = "▁▂▃▄▅▆▇█"

# What a cell shows for a value that is not there: an en dash.
_ABSENT = "\u2013"

# How to read the Trend column of the latest runs.
TREND_NOTE = (
    "Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed "
    f"scale from {_BLOCKS[0]} 0% to {_BLOCKS[-1]} 100%, so rows compare."
)


@dataclass(frozen=True, slots=True)
class EvalRows:
    """The facts of one eval, as plain text."""

    # The latest completed run of each series, the runs and the trend of the series, and its
    # changes.
    latest: Table
    # `<series>: <warning>` for each series whose trial pass rate early stop can bias.
    warnings: list[str]
    # The usage totals of the completed runs of each series, in the columns that a series knows.
    usage: Table | None
    # The metric means of each series that recorded a metric.
    metrics: Table | None
    # Pairwise verdicts of the latest completed run of each series.
    pairwise: Table | None
    # The flips of each series since its previous completed run, or why there is no flip.
    flips: Table | str
    # The runs that did not complete.
    incomplete: Table | None


def eval_rows(item: EvalSummary, mark: Sequence[str], k: Sequence[int]) -> EvalRows:
    series = item["series"]
    return EvalRows(
        latest=_latest_table(series, mark, k),
        warnings=[
            f"{one['name']}: {warning}"
            for one in series
            if (warning := series_early_stop_warning(one["runs"])) is not None
        ],
        usage=_usage_table(series),
        metrics=_metric_table(series),
        pairwise=_pairwise_table(series),
        flips=_flips_table(series),
        incomplete=_incomplete_table(series),
    )


def _align(side: Align, count: int) -> list[Align]:
    return [side] * count


def _latest_table(series: Sequence[SeriesSummary], mark: Sequence[str], k: Sequence[int]) -> Table:
    changes = [_changes_text([run for run in item["runs"] if run["completed"]]) for item in series]
    # The column is there when a series of the eval has a change in the window.
    change_column = any(text != "" for text in changes)
    pass_k_headers = [name for value in k for name in (f"pass@{value}", f"pass^{value}")]
    return Table(
        header=[
            "Series",
            *mark,
            "Runs",
            "Cases",
            "Case pass rate (95% CI)",
            "Trial pass rate (95% CI)",
            *pass_k_headers,
            "Trend",
            "Error trials",
            "Mean trial",
            "Latest run (UTC)",
            *(["Changes in the window"] if change_column else []),
        ],
        align=[
            *_align("left", 1 + len(mark)),
            "right",
            "left",
            "right",
            "right",
            *_align("right", len(pass_k_headers)),
            "left",
            "right",
            "right",
            *_align("left", 2 if change_column else 1),
        ],
        rows=[
            [*_latest_cells(item, mark, k), *([text or _ABSENT] if change_column else [])]
            for item, text in zip(series, changes, strict=True)
        ],
    )


def _latest_cells(item: SeriesSummary, mark: Sequence[str], k: Sequence[int]) -> list[Inline]:
    runs = item["runs"]
    completed = [run for run in runs if run["completed"]]
    count = str(len(completed))
    if len(completed) < len(runs):
        count += f" (+{len(runs) - len(completed)} incomplete)"
    if not completed:
        return [
            item["name"],
            *[_ABSENT] * len(mark),
            count,
            *[_ABSENT] * 3,
            *["not computed: no completed run"] * (2 * len(k)),
            "",
            _ABSENT,
            _ABSENT,
            "no completed run",
        ]
    latest = completed[-1]
    pass_k = item.get("passK", [])
    return [
        item["name"],
        *[label(latest["labels"], name) or MISSING for name in mark],
        count,
        _outcomes_text(latest),
        _counted_rate(latest, "casePassRate"),
        _counted_rate(latest, "trialPassRate"),
        *[
            cell
            for index in range(len(k))
            for cell in _pass_k_cells(pass_k[index] if index < len(pass_k) else None)
        ],
        Span(_sparkline(completed), "code"),
        str(latest["errors"]),
        _duration_text(latest["meanTrialMs"]),
        _latest_run_text(latest),
    ]


def _counted_rate(run: HistoryRun, measure: Literal["casePassRate", "trialPassRate"]) -> str:
    rate = run[measure]
    if rate is None:
        return rate_text(None)
    case_rate, trial_rate = run["casePassRate"], run["trialPassRate"]
    return (
        f"{rate_text(rate)} ({case_rate['n'] if case_rate else 0} cases, "
        f"{trial_rate['n'] if trial_rate else 0} trials)"
    )


def _pass_k_cells(estimate: dict[str, Any] | None) -> list[str]:
    """The pass@k and the pass^k cell of one `k` for the latest completed run of a series."""
    counts = ""
    if (
        estimate is not None
        and estimate.get("included") is not None
        and estimate.get("excluded") is not None
    ):
        trial_counts = f", {estimate['trials']} trials" if "trials" in estimate else ""
        counts = f" ({estimate['included']} cases{trial_counts}; {estimate['excluded']} left out)"
    if estimate is None or estimate["passAtK"] is None or estimate["passHatK"] is None:
        reason = (estimate or {}).get("reason", "no completed run")
        return [f"not computed: {reason}{counts}"] * 2
    return [f"{percent(estimate['passAtK'])}{counts}", f"{percent(estimate['passHatK'])}{counts}"]


def _outcomes_text(run: HistoryRun) -> str:
    """`3 pass, 1 error`: the number of cases of each outcome, or `no cases`."""
    outcomes = run["outcomes"]
    counts = [f"{outcomes[name]} {name}" for name in CASE_OUTCOMES if outcomes[name] > 0]
    return ", ".join(counts) if counts else "no cases"


def _sparkline(runs: Sequence[SeriesRun]) -> str:
    """One block per run, from ▁ (0%) to █ (100%); `·` for a run without a counted trial."""
    top = len(_BLOCKS) - 1
    rates = [run["trialPassRate"] for run in runs]
    return "".join("·" if rate is None else _BLOCKS[js_round(rate["rate"] * top)] for rate in rates)


def _duration_text(ms: float | None) -> str:
    if ms is None:
        return _ABSENT
    if ms < 1000:
        return f"{js_round(ms)} ms"
    return f"{to_fixed(ms / 1000, 1)} s" if ms < 60_000 else f"{to_fixed(ms / 60_000, 1)} min"


def _latest_run_text(run: SeriesRun) -> Inline:
    """The start time and commit, and why the run does not compare with the run before it."""
    parts: list[str | Span] = [time_text(run["time"])]
    if label(run["labels"], "commit"):
        parts.append(f" · {commit_text(run['labels'])}")
    parts.extend(f" · ⚠ {text}" for text in _break_texts(run))
    return parts


def _changes_text(runs: Sequence[SeriesRun]) -> str:
    """`policy changed: trials 3 → 5 at 2026-10-31 14:40; prompt changed to p@2 at …`, or empty."""
    return "; ".join(
        f"{change} at {time_text(run['time'])}" for run in runs for change in _change_texts(run)
    )


def _break_texts(run: SeriesRun) -> list[str]:
    """Why the run does not compare: `dataset changed`, `policy changed: trials 3 → 5`."""
    policy = [
        f"{change['field']} {policy_value_text(change['previous'])} → "
        f"{policy_value_text(change['latest'])}"
        for change in run["policyChanges"]
    ]
    return [
        *(["dataset changed"] if run["datasetChanged"] else []),
        *([f"policy changed: {', '.join(policy)}"] if policy else []),
    ]


def _change_texts(run: SeriesRun) -> list[str]:
    """The changes since the previous completed run: the breaks, then `prompt changed to p@2`."""
    return [
        *_break_texts(run),
        *(f"{change['label']} changed to {change['latest']}" for change in run["labelChanges"]),
    ]


def _usage_table(series: Sequence[SeriesSummary]) -> Table | None:
    usages = [(item, series_usage(item)) for item in series]

    def tokens(name: str) -> list[float | str | None]:
        return [(usage["tokens"] or {}).get(name) for _, usage in usages]

    columns: list[tuple[str, list[float | str | None]]] = [
        ("Tokens in", tokens("input")),
        ("Tokens out", tokens("output")),
        ("Cached", tokens("cached")),
        ("Reasoning", tokens("reasoning")),
        ("Cost (USD)", [usage["cost"] for _, usage in usages]),
        (
            "Judge share",
            [
                judge_share_text(
                    usage,
                    eval_text(item["runs"][0]["evalName"] if item["runs"] else "", item["key"]),
                )
                for item, usage in usages
            ],
        ),
    ]
    known = [column for column in columns if any(value is not None for value in column[1])]
    if not known:
        return None
    return Table(
        header=["Series", *(heading for heading, _ in known)],
        align=["left", *_align("right", len(known))],
        rows=[
            [item["name"], *(_usage_cell(values[row]) for _, values in known)]
            for row, (item, _) in enumerate(usages)
        ],
    )


def _usage_cell(value: float | str | None) -> str:
    if value is None:
        return "unknown"
    return value if isinstance(value, str) else number_text(value)


def _metric_table(series: Sequence[SeriesSummary]) -> Table | None:
    rows: list[Sequence[Inline]] = []
    for item in series:
        means = js_items(metric_means([run for run in item["runs"] if run["completed"]]))
        if means:
            rows.append(
                [item["name"], "; ".join(f"{name}: {number_text(mean)}" for name, mean in means)]
            )
    if not rows:
        return None
    return Table(header=["Series", "Metric means"], align=["left", "left"], rows=rows)


def _pairwise_table(series: Sequence[SeriesSummary]) -> Table | None:
    rows: list[Sequence[Inline]] = [
        [item["name"], f"{result['name']}@{result['version']}", *pairwise_cells(result)]
        for item in series
        for result in item.get("pairwise", [])
    ]
    if not rows:
        return None
    return Table(
        header=["Series", "Scorer", *PAIRWISE_HEADERS],
        align=["left", "left", *_align("right", len(PAIRWISE_HEADERS))],
        rows=rows,
    )


def _flips_table(series: Sequence[SeriesSummary]) -> Table | str:
    """At most 20 flips of each series, and one more row that counts the rest."""
    compared = [(item["name"], found) for item in series if (found := item["flips"]) is not None]
    if not compared:
        return "No series has two completed runs to compare."
    rows: list[Sequence[Inline]] = []
    for name, flips in compared:
        cases = flips["cases"]
        rows.extend(
            [
                name,
                flip["caseId"],
                case_text(flip["previous"]),
                case_text(flip["latest"]),
                short_text(flip["latest"].get("reason", "")),
            ]
            for flip in cases[:MAX_FLIP_ROWS]
        )
        if len(cases) > MAX_FLIP_ROWS:
            rows.append([name, f"… {len(cases) - MAX_FLIP_ROWS} more", "", "", ""])
    if not rows:
        return "No flips since the previous completed run of each series."
    return Table(
        header=["Series", "Case", "Previous", "Latest", "Reason (latest)"],
        align=_align("left", 5),
        rows=rows,
    )


def _incomplete_table(series: Sequence[SeriesSummary]) -> Table | None:
    rows: list[Sequence[Inline]] = [
        [
            item["name"],
            time_text(run["time"]),
            run["runId"],
            f"{len(run['cases'])} of {run['dataset']['size']}",
        ]
        for item in series
        for run in item["runs"]
        if not run["completed"]
    ]
    if not rows:
        return None
    return Table(
        header=["Series", "Started (UTC)", "Run", "Completed cases"],
        align=["left", "left", "left", "right"],
        rows=rows,
    )


def overview_text(summary: HistorySummary) -> list[str]:
    """One sentence each: what the report covers, how runs make series, and the window."""
    runs = summary_runs(summary)
    incomplete = sum(1 for run in runs if not run["completed"])
    count = f"{plural(len(summary['evals']), 'eval')}, {plural(len(runs), 'run')}"
    if incomplete > 0:
        count += f" ({incomplete} incomplete)"
    window = [
        *(
            [f"runs that started at or after {time_text(summary['since'])} UTC"]
            if summary["since"] is not None
            else []
        ),
        *(
            [f"the latest {plural(summary['last'], 'run')} per series"]
            if summary["last"] is not None
            else []
        ),
    ]
    by = summary["by"]
    return [
        f"{count}{_range_text(runs)}.",
        f"Series by {' · '.join(by)}." if by else "One series per eval.",
        *([f"Window: {', '.join(window)}."] if window else []),
    ]


def _range_text(runs: Sequence[SeriesRun]) -> str:
    """`, from 2026-11-01 10:00 to 2026-11-02 10:00 UTC`: the first and the last start time."""
    starts = [start for run in runs if (start := parse_time(run["time"])) is not None]
    if not starts:
        return ""
    first, last = time_text(iso_string(min(starts))), time_text(iso_string(max(starts)))
    return f", from {first} to {last} UTC"
