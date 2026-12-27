"""Fill the shared script-free report template with escaped summary and evidence fragments."""

from __future__ import annotations

import os
import re
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

from evalmany.cli._format import commit_text, interval_text, number_text, percent, plural
from evalmany.cli._history.types import DatasetRef, RateEstimate, TrialRecordsByRun
from evalmany.cli._model.summary import summary_runs
from evalmany.cli._model.types import EvalSummary, HistorySummary, SeriesRun
from evalmany.cli._model.usage import judge_share_text, usage_values
from evalmany.cli._render._html_attention import attention, check_list
from evalmany.cli._render._html_charts import (
    ChartSeries,
    consistency_panels,
    score_panels,
    series_label,
    trend_chart,
)
from evalmany.cli._render._html_evidence import HtmlEvidence, case_list, config_details
from evalmany.cli._render._html_fragments import HTML_BYTES, HtmlLimitError, escaped, joined
from evalmany.cli._render.document import Inline, OutcomeMark, RateMark, RunMark, Table, spans
from evalmany.cli._render.limits import utf8_length
from evalmany.cli._render.pairwise import PAIRWISE_NOTE
from evalmany.cli._render.rows import (
    TREND_NOTE,
    EvalRows,
    break_texts,
    eval_rows,
    label_change_text,
    outcomes_text,
    overview_text,
)
from evalmany.cli._time import time_text
from evalmany.cli._util import js_items, names_order
from evalmany.core.internal import js_number

_PACKAGED = Path(__file__).with_name("report-v1.html")
_TEMPLATE = (
    _PACKAGED
    if _PACKAGED.is_file()
    else Path(__file__).resolve().parents[6] / "spec/report-v1.html"
)
_PAGE, _EVAL, _RUN, _OVERFLOW = _TEMPLATE.read_text(encoding="utf-8").split("\n<!-- fragment -->\n")
_HEADER, _BETWEEN, _FOOTER = re.split(r"{{(?:evaluations|runs)}}", _PAGE)
_SLOTS = re.compile(r"{{(\w+)}}")


@dataclass(frozen=True, slots=True)
class _Context:
    anchors: dict[str, str]
    colors: dict[str, int]


def _fill(fragment: str, **view: str) -> str:
    return _SLOTS.sub(lambda match: view[match[1]], fragment)


def render_html(summary: HistorySummary, trials: TrialRecordsByRun) -> str:
    """The HTML report for the JSON summary, with trial evidence from the same runs."""
    try:
        return joined(_view(summary, trials))
    except HtmlLimitError:
        return _OVERFLOW


def _view(summary: HistorySummary, trials: TrialRecordsByRun) -> Iterator[str]:
    evals = summary["evals"]
    if (
        9 * sum(1 + sum(1 + len(series["runs"]) for series in item["series"]) for item in evals)
        > HTML_BYTES
    ):
        raise HtmlLimitError
    names = {series["name"] for item in evals for series in item["series"]}
    ids = (run["runId"] for run in summary_runs(summary) if run["runId"] in trials)
    context = _Context(
        anchors={name: f"run-{index}" for index, name in enumerate(ids)},
        colors={name: i for i, name in enumerate(sorted(names, key=names_order))},
    )
    navigation = ""
    if len(evals) > 1:
        links = joined(
            f'<li><a href="#eval-{i}">{escaped(item["name"])}</a></li>'
            for i, item in enumerate(evals)
        )
        navigation = f"<nav><ul>{links}</ul></nav>"
    yield _fill(
        _HEADER,
        overview=joined(
            f'<p class="muted">{escaped(sentence)}</p>' for sentence in overview_text(summary)
        ),
        navigation=navigation,
        attention=attention(summary, context.anchors, trials),
        empty="" if evals else "<p>No runs to report.</p>",
    )
    mark = summary["mark"]
    for index, item in enumerate(evals):
        yield _eval_section(item, index, mark, summary.get("k", []), context)
    yield _BETWEEN
    evidence = HtmlEvidence()
    for index, item in enumerate(evals):
        yield from _run_pages(item, index, context, trials, evidence)
    yield _fill(_FOOTER, omissions=evidence.omissions) + "\n"


def _eval_section(
    item: EvalSummary, index: int, mark: Sequence[str], k: Sequence[int], context: _Context
) -> str:
    rows = eval_rows(item, mark, k)
    charts = [ChartSeries(series, context.colors[series["name"]]) for series in item["series"]]
    latest = (
        '<p class="muted">Select the start time of a run to see its cases and trials.</p>'
        if context.anchors
        else ""
    )
    marks = (
        f" Dotted line with a value: the run where {escaped(' or '.join(mark))}"
        " changed to that value."
        if mark
        else ""
    )
    return _fill(
        _EVAL,
        index=str(index),
        name=escaped(item["name"]),
        datasets=_datasets(charts),
        warnings=joined(f'<p class="flag">{escaped(warning)}</p>' for warning in rows.warnings),
        trend=trend_chart(charts, f"Trial pass rate over time, eval {item['name']}"),
        legend=joined(_legend(chart) for chart in charts),
        marks=marks,
        latest=f'{latest}\n{_table(rows.latest, context)}\n<p class="muted">{TREND_NOTE}</p>',
        details=f"{_run_list(charts, mark, context)}\n{_usage_and_pairwise(rows, context)}",
        consistency=consistency_panels(charts),
        scores=score_panels(charts),
        flips=_flips(rows.flips, context),
        incomplete=_incomplete(rows.incomplete, context),
    )


def _legend(item: ChartSeries) -> str:
    completed = sum(run["completed"] for run in item.series["runs"])
    series = series_label(item.series["name"], item.color)
    return f'<li>{series} <span class="muted">({plural(completed, "run")})</span></li>'


def _usage_and_pairwise(rows: EvalRows, context: _Context) -> str:
    usage, metrics, pairwise = rows.usage, rows.metrics, rows.pairwise
    parts: list[str] = []
    if usage is not None or metrics is not None:
        parts.extend(
            (
                "<h3>Usage and metric means</h3>\n",
                _optional_table(usage, context),
                "\n",
                _optional_table(metrics, context),
            )
        )
    if pairwise is not None:
        parts.append(
            f'<h3>Pairwise verdicts</h3><p class="muted">{PAIRWISE_NOTE}</p>'
            f"{_table(pairwise, context)}"
        )
    return "".join(parts)


def _optional_table(table: Table | None, context: _Context) -> str:
    return "" if table is None else _table(table, context)


def _flips(flips: Table | str, context: _Context) -> str:
    if isinstance(flips, str):
        return f'<p class="muted">{escaped(flips)}</p>'
    return (
        '<p class="muted">Cases whose outcome changed from the previous completed run '
        "of the series to the latest one. The outcome shows passed / counted trials.</p>\n"
        f"{_table(flips, context)}"
    )


def _incomplete(table: Table | None, context: _Context) -> str:
    if table is None:
        return ""
    return (
        '<h3>Incomplete runs</h3>\n<p class="muted">These runs have no RunCompleted event: '
        "the process stopped, or the file is cut off. They are not in the trend, "
        "the histograms or the flips.</p>\n"
        f"{_table(table, context)}"
    )


def _table(table: Table, context: _Context) -> str:
    classes = [' class="num"' if side == "right" else "" for side in table.align]
    head = joined(
        f"<th{attr}>{escaped(text)}</th>" for attr, text in zip(classes, table.header, strict=True)
    )

    def row(cells: Sequence[Inline]) -> str:
        values = joined(
            f"<td{attr}>{_inline(cell, context)}</td>"
            for attr, cell in zip(classes, cells, strict=True)
        )
        return f"<tr>{values}</tr>\n"

    return _table_markup(head, joined(row(cells) for cells in table.rows))


def _table_markup(head: str, rows: str) -> str:
    return (
        f'<div class="scroll"><table>\n<thead><tr>{head}</tr></thead>\n'
        f"<tbody>{rows}</tbody>\n</table></div>"
    )


def _inline(value: Inline, context: _Context) -> str:
    parts = []
    for part in spans(value):
        if isinstance(part, str):
            parts.append(escaped(part))
            continue
        mark, text = part.mark, part.text
        if mark == "series":
            parts.append(series_label(text, context.colors[text]))
        elif isinstance(mark, RunMark):
            parts.append(_run_link(mark.run_id, text, context))
        elif isinstance(mark, RateMark):
            parts.append(_rate_cell(mark.rate, mark.unit, mark.cases, mark.trials))
        elif isinstance(mark, OutcomeMark):
            parts.append(f'<span class="o-{mark.outcome}">{escaped(text)}</span>')
        else:
            parts.append(f"<{mark}>{escaped(text)}</{mark}>")
    return "".join(parts)


def _run_link(run_id: str, text: str, context: _Context) -> str:
    anchor = context.anchors.get(run_id)
    shown = escaped(text)
    link = f'<a href="#{anchor}">{shown}</a>' if anchor is not None else shown
    return f'<span title="run {escaped(run_id)}">{link}</span>'


def _rate_cell(rate: RateEstimate | None, unit: str, cases: int, trials: int) -> str:
    if rate is None:
        return "\u2013"
    passes, count = js_number(rate["passes"]), js_number(rate["n"])
    interval = interval_text(rate)
    bounds = f'<br><span class="muted">{interval}</span>' if interval is not None else ""
    return (
        f'{percent(rate["rate"])} <span class="muted" title="{passes} of {count} {unit} passed">'
        f"{passes}/{count}</span>{bounds} ({js_number(cases)} cases, {js_number(trials)} trials)"
    )


def _datasets(charts: Iterable[ChartSeries]) -> str:
    found: dict[str, DatasetRef] = {}
    for item in charts:
        for run in item.series["runs"]:
            dataset = run["dataset"]
            found[f"{dataset['id']} {dataset['hash']}"] = dataset
    label = "Dataset" if len(found) == 1 else "Datasets"
    codes = ", ".join(
        f'<code title="{escaped(row["hash"])}">{escaped(row["id"])} '
        f"{escaped(_hash_head(row['hash']))}</code> ({plural(row['size'], 'case')})"
        for row in found.values()
    )
    return f'<p class="muted">{label}: {codes}.</p>'


def _hash_head(text: str) -> str:
    # The displayed hash prefix is eight UTF-16 units, like String.slice in Node.
    return (
        text.removeprefix("sha256:")
        .encode("utf-16-le", "surrogatepass")[:16]
        .decode("utf-16-le", "surrogatepass")
    )


def _run_list(items: Sequence[ChartSeries], mark: Sequence[str], context: _Context) -> str:
    count = sum(len(item.series["runs"]) for item in items)
    opened = " open" if count <= 30 else ""
    rows = joined(
        _run_row(run, mark, context, _series_cell(item) if index == 0 else "")
        for item in items
        for index, run in enumerate(item.series["runs"])
    )
    marked = joined(f"<th>{escaped(name)}</th>" for name in mark)
    headers = (
        f"<th>Series</th>{marked}<th>Started (UTC)</th>"
        '<th class="num">Trial pass rate (95% CI)</th>'
        '<th class="num">Case pass rate (95% CI)</th><th class="num">Error trials</th>'
        "<th>Commit</th><th>Notes</th>"
    )
    return (
        f"<details{opened}>\n<summary>All {plural(count, 'run')} in the window</summary>\n"
        f"{_table_markup(headers, rows)}\n</details>"
    )


def _series_cell(item: ChartSeries) -> str:
    label = series_label(item.series["name"], item.color)
    return f'<td rowspan="{len(item.series["runs"])}">{label}</td>'


def _run_row(run: SeriesRun, mark: Sequence[str], context: _Context, series: str) -> str:
    cases, trials = run["casePassRate"], run["trialPassRate"]
    cases_n, trials_n = cases["n"] if cases else 0, trials["n"] if trials else 0
    commit = run["labels"].get("commit")
    revision = (
        f'<code title="{escaped(commit)}">{escaped(commit_text(run["labels"]))}</code>'
        if commit
        else "\u2013"
    )
    labels = joined(
        f"<td><code>{escaped(run['labels'].get(name) or '-')}</code></td>" for name in mark
    )
    return (
        f"<tr>{series}{labels}\n"
        f"<td>{_run_link(run['runId'], time_text(run['time']), context)}</td>\n"
        f'<td class="num">{_rate_cell(trials, "trials", cases_n, trials_n)}</td>\n'
        f'<td class="num">{_rate_cell(cases, "cases", cases_n, trials_n)}</td>\n'
        f'<td class="num">{js_number(run["errors"])}</td>\n'
        f"<td>{revision}</td>\n<td>{_notes(run)}</td>\n</tr>"
    )


def _notes(run: SeriesRun) -> str:
    flags = [*(["incomplete"] if not run["completed"] else []), *break_texts(run)]
    return joined(
        [
            *(f'<span class="flag">{escaped(text)}</span><br>' for text in flags),
            *(
                f'<span class="muted">{escaped(label_change_text(change))}</span><br>'
                for change in run["labelChanges"]
            ),
        ]
    )


def _run_pages(
    item: EvalSummary,
    index: int,
    context: _Context,
    trials: TrialRecordsByRun,
    evidence: HtmlEvidence,
) -> Iterator[str]:
    for series in item["series"]:
        latest = (
            next((run for run in reversed(series["runs"]) if run["completed"]), None)
            if "passK" in series
            else None
        )
        color = context.colors[series["name"]]
        for run in series["runs"]:
            anchor = context.anchors.get(run["runId"])
            if anchor is None:
                continue
            heading = _run_heading(
                item["name"], run, series_label(series["name"], color), context, evidence
            )
            view = {
                "anchor": anchor,
                "index": str(index),
                "heading": heading,
                "checks": check_list(run, anchor, evidence),
            }
            available = HTML_BYTES - utf8_length(_fill(_RUN, **view, cases=""))
            cases = case_list(
                (anchor, run["cases"]),
                trials[run["runId"]],
                evidence,
                series.get("passK", []) if run is latest else [],
                available,
            )
            yield _fill(_RUN, **view, cases=cases)


def _run_heading(
    name: str, run: SeriesRun, series: str, context: _Context, evidence: HtmlEvidence
) -> str:
    notes = _notes(run)
    flags = f"<p>{notes}</p>" if notes else ""
    full_labels = " ".join(
        f"<code>{escaped(key)}={escaped(value)}</code>" for key, value in js_items(run["labels"])
    )
    labels = f"Labels: {full_labels}" if full_labels else "No labels."
    source = run["file"].replace(os.sep, "/")
    return (
        f"<h2>{escaped(name)}</h2>\n<p>{series}</p>\n"
        f'<p class="muted">Started {time_text(run["time"])} UTC · '
        f"run <code>{escaped(run['runId'])}</code></p>\n"
        f'<p class="muted">Source JSONL: <code>{escaped(source)}</code></p>\n'
        f'<p>{_inline(outcomes_text(run), context)}</p>\n<p class="muted">{_usage(run)}</p>\n'
        f'{flags}\n<p class="muted">{labels}</p>\n{config_details(run, evidence)}'
    )


def _usage(run: SeriesRun) -> str:
    def count(value: float | None) -> str:
        return "unknown" if value is None else number_text(value)

    values = usage_values(run)
    totals = " / ".join(
        count(values[key])
        for key in ("tokens input", "tokens output", "tokens cached", "tokens reasoning")
    )
    share = (
        judge_share_text(run, f"{run['file']}: run {run['runId']}")
        or "unknown tokens, unknown cost"
    )
    return (
        f"Tokens in / out / cached / reasoning: {totals}; "
        f"cost (USD): {count(run['cost'])}; judge share: {share}"
    )
