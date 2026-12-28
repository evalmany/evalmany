"""Report facts as marked text and table rows, shared by HTML and Markdown."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from evalmany.cli._format import (
    case_text,
    commit_text,
    eval_text,
    number_text,
    percent,
    plural,
    policy_value_text,
    rate_text,
)
from evalmany.cli._history.types import CASE_OUTCOMES, CaseRecord, HistoryRun
from evalmany.cli._model.sampling import case_coverage, coverage_text
from evalmany.cli._model.types import EvalSummary, HistorySummary, SeriesRun, SeriesSummary
from evalmany.cli._model.usage import judge_share_text, metric_means, series_usage
from evalmany.cli._rates import series_early_stop_warning
from evalmany.cli._render.document import Align, Inline, OutcomeMark, RateMark, RunMark, Span, Table
from evalmany.cli._render.limits import MAX_FLIP_ROWS, short_text
from evalmany.cli._render.pairwise import PAIRWISE_HEADERS, pairwise_cells
from evalmany.cli._time import iso_string, time_text
from evalmany.cli._util import MISSING, js_items, js_round, label
from evalmany.core.internal import parse_time
from evalmany.core.util import to_fixed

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
    """The facts of one eval."""

    # The latest completed run of each series, the runs and the trend of the series, and its
    # changes.
    latest: Table
    warnings: Iterable[str]
    series: Sequence[SeriesSummary]

    @property
    def usage(self) -> Table | None:
        return _usage_table(self.series)

    @property
    def metrics(self) -> Table | None:
        return _metric_table(self.series)

    @property
    def pairwise(self) -> Table | None:
        return _pairwise_table(self.series)

    @property
    def flips(self) -> Table | str:
        return _flips_table(self.series)

    @property
    def incomplete(self) -> Table | None:
        return _incomplete_table(self.series)


def _warnings(series: Sequence[SeriesSummary]) -> Iterator[str]:
    for one in series:
        warning = series_early_stop_warning(one["runs"])
        if warning is not None:
            yield f"{one['name']}: {warning}"
        flips = one["flips"]
        changed = [] if flips is None else flips.get("inputChanged", [])
        if changed:
            yield (
                f"{one['name']}: Input changed: {', '.join(changed[:MAX_FLIP_ROWS])}. "
                "Not same-input flips."
            )


def eval_rows(item: EvalSummary, mark: Sequence[str], k: Sequence[int]) -> EvalRows:
    series = item["series"]
    return EvalRows(
        latest=_latest_table(series, mark, k),
        warnings=_warnings(series),
        series=series,
    )


@dataclass(frozen=True, slots=True)
class _Rows:
    length: int
    build: Callable[[], Iterator[Sequence[Inline]]]

    def __len__(self) -> int:
        return self.length

    def __iter__(self) -> Iterator[Sequence[Inline]]:
        return self.build()


def _align(side: Align, count: int) -> list[Align]:
    return [side] * count


def _latest_table(series: Sequence[SeriesSummary], mark: Sequence[str], k: Sequence[int]) -> Table:
    change_column = any(
        run["completed"] and (run["datasetChanged"] or run["policyChanges"] or run["labelChanges"])
        for item in series
        for run in item["runs"]
    )

    def rows() -> Iterator[Sequence[Inline]]:
        for item in series:
            text = (
                _changes_text([run for run in item["runs"] if run["completed"]])
                if change_column
                else ""
            )
            yield [*_latest_cells(item, mark, k), *([text or _ABSENT] if change_column else [])]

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
        rows=_Rows(len(series), rows),
    )


def _latest_cells(item: SeriesSummary, mark: Sequence[str], k: Sequence[int]) -> list[Inline]:
    runs = item["runs"]
    completed = [run for run in runs if run["completed"]]
    count = str(len(completed))
    if len(completed) < len(runs):
        count += f" (+{len(runs) - len(completed)} incomplete)"
    if not completed:
        return [
            Span(item["name"], "series"),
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
        Span(item["name"], "series"),
        *[label(latest["labels"], name) or MISSING for name in mark],
        count,
        _cases_text(latest),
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


def _counted_rate(run: HistoryRun, measure: Literal["casePassRate", "trialPassRate"]) -> Inline:
    rate = run[measure]
    if rate is None:
        return _ABSENT
    case_rate, trial_rate = run["casePassRate"], run["trialPassRate"]
    cases = case_rate["n"] if case_rate else 0
    trials = trial_rate["n"] if trial_rate else 0
    unit: Literal["cases", "trials"] = "cases" if measure == "casePassRate" else "trials"
    return Span(
        f"{rate_text(rate)} ({cases} cases, {trials} trials)", RateMark(rate, unit, cases, trials)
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


def _cases_text(run: HistoryRun) -> Inline:
    """The outcomes of a run, and how much of its dataset it covers when that is not all."""
    coverage = case_coverage(run)
    outcomes = outcomes_text(run)
    if coverage is None:
        return outcomes
    parts = [outcomes] if isinstance(outcomes, str | Span) else list(outcomes)
    return [*parts, f" · {coverage_text(coverage)}"]


def outcomes_text(run: HistoryRun) -> Inline:
    """The number of cases of each outcome, or `no cases`."""
    outcomes = run["outcomes"]
    parts: list[str | Span] = []
    for name in CASE_OUTCOMES:
        if outcomes[name] > 0:
            if parts:
                parts.append(", ")
            parts.append(Span(f"{outcomes[name]} {name}", OutcomeMark(name)))
    return parts or "no cases"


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
    parts: list[str | Span] = [Span(time_text(run["time"]), RunMark(run["runId"]))]
    if label(run["labels"], "commit"):
        parts.append(f" · {commit_text(run['labels'])}")
    parts.extend(f" · ⚠ {text}" for text in break_texts(run))
    return parts


def _changes_text(runs: Sequence[SeriesRun]) -> str:
    """`policy changed: trials 3 → 5 at 2026-10-31 14:40; prompt changed to p@2 at …`, or empty."""
    return "; ".join(
        f"{change} at {time_text(run['time'])}" for run in runs for change in change_texts(run)
    )


def break_texts(run: SeriesRun) -> list[str]:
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


def label_change_text(change: dict[str, str]) -> str:
    return f"{change['label']} changed to {change['latest']}"


def change_texts(run: SeriesRun) -> list[str]:
    """The changes since the previous completed run: the breaks, then label changes."""
    return [*break_texts(run), *(label_change_text(change) for change in run["labelChanges"])]


def _usage_values(item: SeriesSummary) -> tuple[float | str | None, ...]:
    usage = series_usage(item)
    tokens = usage["tokens"] or {}
    context = eval_text(item["runs"][0]["evalName"] if item["runs"] else "", item["key"])
    return (
        tokens.get("input"),
        tokens.get("output"),
        tokens.get("cached"),
        tokens.get("reasoning"),
        usage["cost"],
        judge_share_text(usage, context),
    )


def _usage_table(series: Sequence[SeriesSummary]) -> Table | None:
    headings = ("Tokens in", "Tokens out", "Cached", "Reasoning", "Cost (USD)", "Judge share")
    present = [False] * len(headings)
    for item in series:
        for index, value in enumerate(_usage_values(item)):
            if value is not None:
                present[index] = True
    known = [index for index, found in enumerate(present) if found]
    if not known:
        return None

    def rows() -> Iterator[Sequence[Inline]]:
        for item in series:
            values = _usage_values(item)
            yield [Span(item["name"], "series"), *(_usage_cell(values[index]) for index in known)]

    return Table(
        header=["Series", *(headings[index] for index in known)],
        align=["left", *_align("right", len(known))],
        rows=_Rows(len(series), rows),
    )


def _usage_cell(value: float | str | None) -> str:
    if value is None:
        return "unknown"
    return value if isinstance(value, str) else number_text(value)


def _has_metrics(runs: Sequence[SeriesRun]) -> bool:
    return any(
        run["completed"] and any(samples for samples in run["metrics"].values()) for run in runs
    )


def _metric_table(series: Sequence[SeriesSummary]) -> Table | None:
    count = sum(_has_metrics(item["runs"]) for item in series)
    if not count:
        return None

    def rows() -> Iterator[Sequence[Inline]]:
        for item in series:
            if not _has_metrics(item["runs"]):
                continue
            means = js_items(metric_means([run for run in item["runs"] if run["completed"]]))
            yield [
                Span(item["name"], "series"),
                "; ".join(f"{name}: {number_text(mean)}" for name, mean in means),
            ]

    return Table(header=["Series", "Metric means"], align=["left", "left"], rows=_Rows(count, rows))


def _pairwise_table(series: Sequence[SeriesSummary]) -> Table | None:
    count = sum(len(item.get("pairwise", [])) for item in series)
    if not count:
        return None

    def rows() -> Iterator[Sequence[Inline]]:
        for item in series:
            for result in item.get("pairwise", []):
                yield [
                    Span(item["name"], "series"),
                    f"{result['name']}@{result['version']}",
                    *pairwise_cells(result),
                ]

    return Table(
        header=["Series", "Scorer", *PAIRWISE_HEADERS],
        align=["left", "left", *_align("right", len(PAIRWISE_HEADERS))],
        rows=_Rows(count, rows),
    )


def _case_outcome(record: CaseRecord) -> Span:
    return Span(case_text(record), OutcomeMark(record["outcome"]))


def _flips_table(series: Sequence[SeriesSummary]) -> Table | str:
    """At most 20 flips of each series, and one more row that counts the rest."""
    if not any(item["flips"] is not None for item in series):
        return "No series has two completed runs to compare."
    count = sum(
        min(len(flips["cases"]), MAX_FLIP_ROWS) + (len(flips["cases"]) > MAX_FLIP_ROWS)
        for item in series
        if (flips := item["flips"]) is not None
    )
    if not count:
        return "No flips since the previous completed run of each series."

    def rows() -> Iterator[Sequence[Inline]]:
        for item in series:
            flips = item["flips"]
            if flips is None:
                continue
            cases = flips["cases"]
            for flip in cases[:MAX_FLIP_ROWS]:
                yield [
                    Span(item["name"], "series"),
                    flip["caseId"],
                    _case_outcome(flip["previous"]),
                    _case_outcome(flip["latest"]),
                    short_text(flip["latest"].get("reason", "")),
                ]
            if len(cases) > MAX_FLIP_ROWS:
                yield [
                    Span(item["name"], "series"),
                    f"… {len(cases) - MAX_FLIP_ROWS} more",
                    "",
                    "",
                    "",
                ]

    return Table(
        header=["Series", "Case", "Previous", "Latest", "Reason (latest)"],
        align=_align("left", 5),
        rows=_Rows(count, rows),
    )


def _incomplete_table(series: Sequence[SeriesSummary]) -> Table | None:
    count = sum(not run["completed"] for item in series for run in item["runs"])
    if not count:
        return None

    def rows() -> Iterator[Sequence[Inline]]:
        for item in series:
            for run in item["runs"]:
                if not run["completed"]:
                    yield [
                        Span(item["name"], "series"),
                        Span(time_text(run["time"]), RunMark(run["runId"])),
                        run["runId"],
                        f"{len(run['cases'])} of {run['dataset']['size']}",
                    ]

    return Table(
        header=["Series", "Started (UTC)", "Run", "Completed cases"],
        align=["left", "left", "left", "right"],
        rows=_Rows(count, rows),
    )


def overview_text(summary: HistorySummary) -> list[str]:
    """One sentence each: what the report covers, how runs make series, and the window."""
    runs = (run for item in summary["evals"] for series in item["series"] for run in series["runs"])
    run_count = incomplete = 0
    first: int | None = None
    last: int | None = None
    for run in runs:
        run_count += 1
        incomplete += not run["completed"]
        start = parse_time(run["time"])
        if start is not None:
            first = start if first is None else min(first, start)
            last = start if last is None else max(last, start)
    count = f"{plural(len(summary['evals']), 'eval')}, {plural(run_count, 'run')}"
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
    date_range = (
        f", from {time_text(iso_string(first))} to {time_text(iso_string(last))} UTC"
        if first is not None and last is not None
        else ""
    )
    return [
        f"{count}{date_range}.",
        f"Series by {' · '.join(by)}." if by else "One series per eval.",
        *([f"Window: {', '.join(window)}."] if window else []),
    ]
