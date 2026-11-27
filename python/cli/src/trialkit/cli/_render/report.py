"""The Markdown report of `trialkit report`, for `$GITHUB_STEP_SUMMARY` or a pull request comment:
per eval, a table with the latest completed run of each series, a sparkline, flips, and the
recorded spans and logs. It is `render/markdown.ts` and `render/report.ts`, and it writes the same
bytes.

The report never has more than `MARKDOWN_BYTES` bytes. When the tables alone are too big, each eval
gets a share of them. The evidence (spans and logs) takes what is left, and each line that does not
fit is counted in a closing line.
"""

from __future__ import annotations

import os
from collections.abc import Callable, Sequence
from dataclasses import dataclass

from trialkit.cli._format import percent
from trialkit.cli._history.trials import read_trials
from trialkit.cli._history.types import TrialRecord, TrialRecordsByRun
from trialkit.cli._model.summary import summary_runs
from trialkit.cli._model.types import EvalSummary, HistorySummary, SeriesRun
from trialkit.cli._render.document import (
    Block,
    Heading,
    Paragraph,
    Span,
    Table,
    escape_markdown,
    write_markdown,
)
from trialkit.cli._render.limits import MARKDOWN_BYTES, bounded, utf8_length
from trialkit.cli._render.pairwise import PAIRWISE_NOTE
from trialkit.cli._render.rows import TREND_NOTE, EvalRows, eval_rows, overview_text
from trialkit.cli._render.trace import TraceBudget, trace_markdown
from trialkit.core.internal import js_number
from trialkit.core.util import trim_text

_FLIPS_NOTE = " since the previous completed run (outcome, passed / counted trials):"
_INCOMPLETE_NOTE = " (no RunCompleted event; not in the trend):"


@dataclass(frozen=True, slots=True)
class _EvalPart:
    """An eval with its rows."""

    item: EvalSummary
    rows: EvalRows


def render_report(summary: HistorySummary, on_warning: Callable[[str], None]) -> str:
    """The Markdown report of a summary. It reads the spans and logs of the runs of the summary
    from their files, and calls `on_warning` with the text of each problem that it finds there."""
    return _markdown(summary, read_trials(summary_runs(summary), on_warning))


def _markdown(summary: HistorySummary, trials: TrialRecordsByRun) -> str:
    """The report of a summary, with the evidence of `trials` (see `read_trials`)."""
    evals = [
        _EvalPart(item, eval_rows(item, summary["mark"], summary.get("k", [])))
        for item in summary["evals"]
    ]
    lines = _block_lines(
        [
            Heading(1, "trialkit report"),
            Paragraph(" ".join(overview_text(summary))),
            *([] if evals else [Paragraph("No runs to report.")]),
        ]
    )
    lines.extend(_table_lines(evals, lines))
    for part in evals:
        title = [Heading(3, f"Details: {part.item['name']}")] if len(evals) > 1 else []
        lines.extend(_block_lines([*title, *_detail_blocks(part.rows)]))
        if "k" in summary:
            lines.extend(_block_lines(_case_estimate_blocks(part.item)))
    budget = TraceBudget()
    budget.remaining = max(0, budget.remaining - _size(lines))
    for part in evals:
        lines.extend(_trace_lines(part.item, trials, budget))
    if budget.omitted_sources > 0:
        lines.extend([f"{budget.omitted_sources} source line(s) omitted; see source JSONL.", ""])
    if budget.omitted_spans > 0 or budget.omitted_logs > 0:
        lines.extend(
            [
                f"{budget.omitted_spans} span(s) and {budget.omitted_logs} log(s) omitted; "
                "see source JSONL.",
                "",
            ]
        )
    return _bounded_report(lines)


def _size(lines: Sequence[str]) -> int:
    """The bytes of the lines, each with its line end."""
    return utf8_length("\n".join(lines) + "\n")


def _case_estimate_blocks(item: EvalSummary) -> list[Block]:
    rows = [
        [
            series["name"],
            case["caseId"],
            str(estimate["k"]),
            _case_estimate(case["passAtK"], case),
            _case_estimate(case["passHatK"], case),
        ]
        for series in item["series"]
        for estimate in series.get("passK", [])
        for case in estimate["cases"]
    ]
    if not rows:
        return []
    return [
        Paragraph("Per-case estimates of the latest completed run:"),
        Table(
            header=["Series", "Case", "k", "pass@k", "pass^k"],
            align=["left", "left", "right", "right", "right"],
            rows=rows,
        ),
    ]


def _case_estimate(value: float | None, case: dict[str, object]) -> str:
    return (
        f"not computed: {case['reason']}"
        if value is None
        else f"{percent(value)} (1 case, {case['trials']} trials)"
    )


def _block_lines(blocks: Sequence[Block]) -> list[str]:
    """The lines that `write_markdown` writes for the blocks; a blank line ends each block."""
    return write_markdown(blocks).split("\n") if blocks else []


def _detail_blocks(rows: EvalRows) -> list[Block]:
    """The rows of an eval after its table, which the size limit can cut."""
    blocks: list[Block] = [
        Paragraph(Span(TREND_NOTE, "em")),
        *(Paragraph(text) for text in rows.warnings),
    ]
    blocks.extend(table for table in (rows.usage, rows.metrics) if table is not None)
    if rows.pairwise is not None:
        blocks.extend([Paragraph(f"Pairwise verdicts. {PAIRWISE_NOTE}"), rows.pairwise])
    if isinstance(rows.flips, str):
        blocks.append(Paragraph(rows.flips))
    else:
        blocks.extend([_lead("Flips", _FLIPS_NOTE), rows.flips])
    if rows.incomplete is not None:
        blocks.extend([_lead("Incomplete runs", _INCOMPLETE_NOTE), rows.incomplete])
    return blocks


def _lead(subject: str, rest: str) -> Block:
    """A paragraph that starts with its subject in bold."""
    return Paragraph([Span(subject, "strong"), rest])


def _table_lines(evals: Sequence[_EvalPart], prefix: Sequence[str]) -> list[str]:
    """The table of each eval. Give every eval a share when the tables alone would exceed the
    report limit."""
    tables = [_block_lines([Heading(2, part.item["name"]), part.rows.latest]) for part in evals]
    available = max(0, MARKDOWN_BYTES - _size(prefix) - 256)
    sizes = [_size(table) for table in tables]
    if sum(sizes) <= available:
        return [line for table in tables for line in table]
    lines: list[str] = []
    remaining = available
    for index, table in enumerate(tables):
        selected = _select_table_lines(table, remaining // (len(tables) - index), sizes[index])
        lines.extend(selected)
        remaining -= _size(selected)
    return lines


def _select_table_lines(table: Sequence[str], share: int, total_size: int) -> list[str]:
    """Keep as many complete table lines as fit within this eval's share."""
    selected: list[str] = []
    used = 0
    reserve = 80 if total_size > share else 0
    shortened = False
    for index, original in enumerate(table):
        line = original
        if index == 0 and utf8_length(f"{line}\n") > share - 320:
            line = f"{bounded(line, max(4, min(1024, share - 320)))}…"
            shortened = True
        size = utf8_length(f"{line}\n")
        if used + size > share - reserve:
            break
        selected.append(line)
        used += size
    if len(selected) < len(table):
        left_out = len(table) - len(selected)
        selected.extend([f"{left_out} table line(s) omitted; see source JSONL.", ""])
    if shortened:
        selected.extend(["Part of the eval name omitted; see source JSONL.", ""])
    return selected


def _bounded_report(lines: Sequence[str]) -> str:
    report = _text(lines)
    if utf8_length(report) <= MARKDOWN_BYTES:
        return report
    kept: list[str] = []
    used = 0
    for line in lines:
        size = utf8_length(f"{line}\n")
        if used + size > MARKDOWN_BYTES - 160:
            break
        kept.append(line)
        used += size
    return f"{_text(kept)}\n{len(lines) - len(kept)} report line(s) omitted; see source JSONL.\n"


def _text(lines: Sequence[str]) -> str:
    """The lines joined, with no white space at their end, and one line end. The report starts with
    `##`, so `trim_text` trims its end only."""
    return trim_text("\n".join(lines)) + "\n"


def _source_path(file: str) -> str:
    """The file of a run as the report shows it: with `/` between its parts on every system."""
    return file.replace(os.sep, "/")


def _trace_lines(item: EvalSummary, trials: TrialRecordsByRun, budget: TraceBudget) -> list[str]:
    lines: list[str] = []
    for series in item["series"]:
        for run in series["runs"]:
            lines.extend(_run_trace_lines(run, trials, budget))
    return lines


def _run_trace_lines(run: SeriesRun, trials: TrialRecordsByRun, budget: TraceBudget) -> list[str]:
    """The line that names the file of a run, and the evidence of its trials."""
    lines: list[str] = []
    source = (
        f"Source JSONL for run {escape_markdown(run['runId'])}: "
        f"{escape_markdown(_source_path(run['file']))}"
    )
    source_bytes = utf8_length(f"{source}\n\n")
    if source_bytes + 128 <= budget.remaining:
        lines.extend([source, ""])
        budget.remaining -= source_bytes
    else:
        budget.omitted_sources += 1
    for case_id, records in trials.get(run["runId"], {}).items():
        for trial in records:
            _append_trial_trace(lines, run["runId"], case_id, trial, budget)
    return lines


def _append_trial_trace(
    lines: list[str], run_id: str, case_id: str, trial: TrialRecord, budget: TraceBudget
) -> None:
    if not (trial.get("spans") or trial.get("logs")):
        return
    unrecorded = "" if "outcome" in trial else " (No trial completion recorded)"
    heading = (
        f"**Trace and logs** in run {escape_markdown(run_id[:300])}, "
        f"case {escape_markdown(case_id[:300])}, trial {js_number(trial['trial'])}{unrecorded}:"
    )
    heading_bytes = utf8_length(f"{heading}\n\n\n")
    if heading_bytes + 128 > budget.remaining:
        budget.omitted_spans += len(trial.get("spans", ()))
        budget.omitted_logs += len(trial.get("logs", []))
        return
    budget.remaining -= heading_bytes
    trace = trace_markdown(trial, budget)
    if trace:
        lines.extend([heading, "", *trace, ""])
