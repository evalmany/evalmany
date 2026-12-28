"""The tag report as text or GitHub-flavored Markdown (`spec/cli.md#tag-report`)."""

from __future__ import annotations

from evalmany.cli._format import eval_text, rate_text
from evalmany.cli._model.sampling import coverage_text
from evalmany.cli._model.tags import TagReport
from evalmany.cli._render.document import (
    Align,
    Block,
    Heading,
    Paragraph,
    Table,
    write_markdown,
    write_text,
)
from evalmany.cli._time import time_text
from evalmany.core.internal import json_text

_FAIL_NOTE = "Fail rate: the share of decided cases that failed."
_TRIAL_NOTE = " Trial fail rate: the share of counted trials that failed."


def render_tags(report: TagReport, fmt: str) -> str:
    """The report as `text` or `markdown`."""
    blocks: list[Block] = [Heading(1, f"Tags starting with {json_text(report['prefix'])}")]
    any_trials = False
    for series in report["series"]:
        trials = any(row["trialFailRate"] is not None for row in series["tags"])
        any_trials = any_trials or trials
        rows = [
            [
                row["tag"],
                str(row["cases"]),
                str(row["decided"]),
                str(row["errors"]),
                rate_text(row["passRate"]),
                rate_text(row["failRate"]),
                *([rate_text(row["trialFailRate"])] if trials else []),
            ]
            for row in series["tags"]
        ]
        header = ["Tag", "Cases", "Decided", "Errors", "Pass rate (95% CI)", "Fail rate (95% CI)"]
        align: list[Align] = ["left", "right", "right", "right", "right", "right"]
        if trials:
            header.append("Trial fail rate (95% CI)")
            align.append("right")
        coverage = series.get("coverage")
        note = f" · {coverage_text(coverage)}" if coverage else ""
        blocks += [
            Heading(2, eval_text(series["eval"], series["key"])),
            Paragraph(
                f"Latest completed run: {time_text(series['time'])} UTC, {series['runId']}{note}"
            ),
            Table(header, align, rows),
        ]
    blocks.append(Paragraph(_FAIL_NOTE + (_TRIAL_NOTE if any_trials else "")))
    return write_text(blocks) if fmt == "text" else write_markdown(blocks)
