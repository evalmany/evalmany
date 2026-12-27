"""Large text tables and bounded Markdown details match the shared contract."""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from pathlib import Path
from typing import cast

import pytest

from evalmany.cli._format import case_text
from evalmany.cli._history.read import read_history
from evalmany.cli._history.types import CaseRecord, HistoryRun
from evalmany.cli._model.summary import summarize_history
from evalmany.cli._model.types import SeriesRun, SeriesSummary, SummaryOptions
from evalmany.cli._render import report, rows
from evalmany.cli._render.document import Inline, Table, write_text
from evalmany.cli._render.report import _markdown

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
FIXTURE = json.loads((ROOT / "large-render.json").read_text(encoding="utf-8"))


def test_large_text_table() -> None:
    text = write_text(
        [
            Table(
                header=[FIXTURE["tableHeader"]], align=["left"], rows=[["x"]] * FIXTURE["tableRows"]
            )
        ]
    )
    assert text.startswith("Value\n-----\n")
    assert len(text.split("\n")) == FIXTURE["tableRows"] + 3


def test_large_markdown_case_details_are_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    source = read_history([str(ROOT / "histories/gate/base.jsonl")])["runs"][0]
    case = source["cases"][0]
    run = cast(
        "HistoryRun",
        {**source, "cases": [{**case, "caseId": f"c{i}"} for i in range(FIXTURE["caseRows"])]},
    )
    summary = summarize_history([run], SummaryOptions(k=[1]))
    calls = 0
    original = report._case_estimate

    def count(value: float | None, case: dict[str, object]) -> str:
        nonlocal calls
        calls += 1
        return original(value, case)

    monkeypatch.setattr(report, "_case_estimate", count)
    text = _markdown(summary, {})
    assert FIXTURE["detailHeading"] in text
    assert FIXTURE["omission"] in text
    shown = len(re.findall(r"^\| .* \| c\d+ \| 1 \|", text, re.MULTILINE))
    omitted = FIXTURE["caseRows"] - shown + FIXTURE["omittedTailLines"]
    assert f"{omitted} report line(s) omitted;" in text
    assert len(text.encode("utf-8")) <= 65_536
    assert calls < 4000


def test_large_markdown_series_rows_are_bounded(monkeypatch: pytest.MonkeyPatch) -> None:
    source = read_history([str(ROOT / "histories/gate/base.jsonl")])["runs"][0]
    summary = summarize_history([source])
    evaluation = summary["evals"][0]
    template = evaluation["series"][0]
    original_run = template["runs"][0]
    run = cast("SeriesRun", {**original_run, "tokens": {"input": 10, "output": 10}})
    case = original_run["cases"][0]
    evaluation["series"] = [
        {
            **template,
            "name": f"model-{index}",
            "runs": [run],
            "flips": {
                "previousRunId": "before",
                "latestRunId": "after",
                "cases": [{"caseId": case["caseId"], "previous": case, "latest": case}],
            },
        }
        for index in range(FIXTURE["seriesRows"])
    ]
    built = 0
    original = rows._latest_cells
    usage_built = 0
    flips_built = 0
    usage_cell = rows._usage_cell
    original_case_text = case_text

    def count(item: SeriesSummary, mark: Sequence[str], k: Sequence[int]) -> list[Inline]:
        nonlocal built
        built += 1
        return original(item, mark, k)

    def count_usage(value: float | str | None) -> str:
        nonlocal usage_built
        usage_built += 1
        return usage_cell(value)

    def count_flip(record: CaseRecord) -> str:
        nonlocal flips_built
        flips_built += 1
        return original_case_text(record)

    monkeypatch.setattr(rows, "_latest_cells", count)
    monkeypatch.setattr(rows, "_usage_cell", count_usage)
    monkeypatch.setattr(rows, "case_text", count_flip)
    text = _markdown(summary, {})
    assert "table line(s) omitted; see source JSONL." in text
    assert "model-0" in text
    assert built < FIXTURE["maxSeriesRowsBuilt"]
    assert usage_built < 100
    assert flips_built == 0
