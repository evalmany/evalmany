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
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass

from trialkit.cli._format import percent
from trialkit.cli._history.trials import read_trials
from trialkit.cli._history.types import TrialRecord, TrialRecordsByRun
from trialkit.cli._model.summary import summary_runs
from trialkit.cli._model.types import EvalSummary, HistorySummary, SeriesRun
from trialkit.cli._render.document import (
    Block,
    Bullets,
    Heading,
    Paragraph,
    Span,
    Table,
    _markdown_row,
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
    evals = summary["evals"]
    lines = _ReportLines()
    _append_blocks(
        lines,
        [
            Heading(1, "trialkit report"),
            Paragraph(" ".join(overview_text(summary))),
            *([] if evals else [Paragraph("No runs to report.")]),
        ],
    )
    _append_tables(lines, summary)
    for item in evals:
        rows = eval_rows(item, summary["mark"], summary.get("k", []))
        _append_blocks(lines, _detail_blocks(rows, item["name"] if len(evals) > 1 else None))
        if "k" in summary:
            _append_case_estimates(lines, item)
    budget = TraceBudget()
    budget.remaining = max(0, budget.remaining - lines.bytes)
    for item in evals:
        for line in _trace_lines(item, trials, budget):
            lines.add(line)
    if budget.omitted_sources > 0:
        lines.add(f"{budget.omitted_sources} source line(s) omitted; see source JSONL.")
        lines.add("")
    if budget.omitted_spans > 0 or budget.omitted_logs > 0:
        lines.add(
            f"{budget.omitted_spans} span(s) and {budget.omitted_logs} log(s) omitted; "
            "see source JSONL."
        )
        lines.add("")
    return lines.finish()


def _append_case_estimates(lines: _ReportLines, item: EvalSummary) -> None:
    count = sum(
        len(estimate["cases"]) for series in item["series"] for estimate in series.get("passK", [])
    )
    if not count:
        return
    _append_blocks(lines, [Paragraph("Per-case estimates of the latest completed run:")])
    lines.add(_markdown_row(["Series", "Case", "k", "pass@k", "pass^k"]))
    lines.add(_markdown_row([":--", ":--", "--:", "--:", "--:"]))
    for series in item["series"]:
        for estimate in series.get("passK", []):
            cases = estimate["cases"]
            for index, case in enumerate(cases):
                if lines.overflow:
                    lines.skip(len(cases) - index)
                    break
                lines.add(
                    _markdown_row(
                        [
                            series["name"],
                            case["caseId"],
                            str(estimate["k"]),
                            _case_estimate(case["passAtK"], case),
                            _case_estimate(case["passHatK"], case),
                        ]
                    )
                )
    lines.add("")


def _append_blocks(lines: _ReportLines, blocks: Iterable[Block]) -> None:
    first = True
    for block in blocks:
        if not first:
            lines.add("")
        first = False
        if lines.overflow:
            count = (
                2 + len(block.rows)
                if isinstance(block, Table)
                else max(1, len(block.items))
                if isinstance(block, Bullets)
                else 1
            )
            lines.skip(count)
        elif isinstance(block, Table):
            lines.add(_markdown_row(block.header))
            lines.add(
                _markdown_row(["--:" if align == "right" else ":--" for align in block.align])
            )
            iterator = iter(block.rows)
            for row_index in range(len(block.rows)):
                if lines.overflow:
                    lines.skip(len(block.rows) - row_index)
                    break
                lines.add(_markdown_row(next(iterator)))
        elif isinstance(block, Bullets) and block.items:
            for item in block.items:
                if lines.overflow:
                    lines.skip(1)
                else:
                    lines.add(_block_lines([Bullets([item])])[0])
        else:
            lines.add(_block_lines([block])[0])
    if not first:
        lines.add("")


def _case_estimate(value: float | None, case: dict[str, object]) -> str:
    return (
        f"not computed: {case['reason']}"
        if value is None
        else f"{percent(value)} (1 case, {case['trials']} trials)"
    )


def _block_lines(blocks: Sequence[Block]) -> list[str]:
    """The lines that `write_markdown` writes for the blocks; a blank line ends each block."""
    return write_markdown(blocks).split("\n") if blocks else []


def _detail_blocks(rows: EvalRows, name: str | None) -> Iterator[Block]:
    """The rows of an eval after its table, which the size limit can cut."""
    if name is not None:
        yield Heading(3, f"Details: {name}")
    yield Paragraph(Span(TREND_NOTE, "em"))
    for warning in rows.warnings:
        yield Paragraph(warning)
    usage, metrics = rows.usage, rows.metrics
    if usage is not None:
        yield usage
    if metrics is not None:
        yield metrics
    pairwise = rows.pairwise
    if pairwise is not None:
        yield Paragraph(f"Pairwise verdicts. {PAIRWISE_NOTE}")
        yield pairwise
    flips = rows.flips
    if isinstance(flips, str):
        yield Paragraph(flips)
    else:
        yield _lead("Flips", _FLIPS_NOTE)
        yield flips
    incomplete = rows.incomplete
    if incomplete is not None:
        yield _lead("Incomplete runs", _INCOMPLETE_NOTE)
        yield incomplete


def _lead(subject: str, rest: str) -> Block:
    """A paragraph that starts with its subject in bold."""
    return Paragraph([Span(subject, "strong"), rest])


def _append_tables(output: _ReportLines, summary: HistorySummary) -> None:
    """Give each eval its table share without retaining omitted formatted rows."""
    evals = summary["evals"]

    def part_of(item: EvalSummary) -> _EvalPart:
        return _EvalPart(item, eval_rows(item, summary["mark"], summary.get("k", [])))

    available = max(0, MARKDOWN_BYTES - output.bytes - 256)
    total = 0
    for item in evals:
        total += _table_size(part_of(item), available)
        if total > available:
            break
    if total <= available:
        for item in evals:
            for line in _table_lines(part_of(item)):
                output.add(line)
        return
    remaining = available
    for index, item in enumerate(evals):
        part = part_of(item)
        share = remaining // (len(evals) - index)
        reserve = 80 if _table_size(part, share) > share else 0
        used = selected = 0
        shortened = False
        for original in _table_lines(part):
            line = original
            if selected == 0 and utf8_length(line) + 1 > share - 320:
                line = f"{bounded(line, max(4, min(1024, share - 320)))}…"
                shortened = True
            size = utf8_length(line) + 1
            if used + size > share - reserve:
                break
            output.add(line)
            selected += 1
            used += size
        total_lines = len(part.rows.latest.rows) + 5
        if selected < total_lines:
            notice = f"{total_lines - selected} table line(s) omitted; see source JSONL."
            output.add(notice)
            output.add("")
            used += utf8_length(notice) + 2
        if shortened:
            notice = "Part of the eval name omitted; see source JSONL."
            output.add(notice)
            output.add("")
            used += utf8_length(notice) + 2
        remaining -= used


def _table_lines(part: _EvalPart) -> Iterator[str]:
    yield f"### {escape_markdown(part.item['name'])}"
    yield ""
    yield _markdown_row(part.rows.latest.header)
    yield _markdown_row(["--:" if align == "right" else ":--" for align in part.rows.latest.align])
    for row in part.rows.latest.rows:
        yield _markdown_row(row)
    yield ""


def _table_size(part: _EvalPart, limit: int) -> int:
    size = 0
    for line in _table_lines(part):
        size += utf8_length(line) + 1
        if size > limit:
            return limit + 1
    return size


class _ReportLines:
    def __init__(self) -> None:
        self.lines: list[str] = []
        self.bytes = 0
        self.count = 0
        self.overflow = False
        self.tail: str | None = None

    def add(self, line: str) -> None:
        self.count += 1
        if self.overflow:
            return
        previous = self.bytes
        size = utf8_length(line) + 1
        self.bytes = min(MARKDOWN_BYTES + 1, previous + size)
        trimmed = trim_text("\0" + line)[1:]
        if trimmed and previous + utf8_length(trimmed) + 1 > MARKDOWN_BYTES:
            self.overflow = True
        if previous + size <= MARKDOWN_BYTES:
            self.lines.append(line)
        elif not self.overflow and trimmed:
            self.tail = trimmed

    def skip(self, count: int) -> None:
        self.count += count

    def finish(self) -> str:
        if not self.overflow:
            return _text(self.lines if self.tail is None else [*self.lines, self.tail])
        kept: list[str] = []
        used = 0
        for line in self.lines:
            size = utf8_length(line) + 1
            if used + size > MARKDOWN_BYTES - 160:
                break
            kept.append(line)
            used += size
        return (
            f"{_text(kept)}\n{self.count - len(kept)} report line(s) omitted; see source JSONL.\n"
        )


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
