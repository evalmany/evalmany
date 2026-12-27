"""`report --tags` beyond the shared fixture rows: the output file and unsafe counts."""

from __future__ import annotations

from pathlib import Path

import pytest

from evalmany.cli._history.read import read_history
from evalmany.cli._history.types import CaseRecord
from evalmany.cli._main import main
from evalmany.cli._model._counts import UnsafeCountError
from evalmany.cli._model.summary import summarize_history
from evalmany.cli._model.tags import TagReport, summarize_tags
from evalmany.cli._render.tags import render_tags

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"


def test_the_table_goes_to_out_and_nothing_to_stdout(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    out = tmp_path / "tags.md"
    history = str(ROOT / "histories/head/head.jsonl")
    code = main(
        ["report", history, "--tags", "regression", "--format", "markdown", "--out", str(out)]
    )
    assert (code, capsys.readouterr().out) == (0, "")
    assert "| regression |" in out.read_text(encoding="utf-8")


def test_trial_counts_that_overflow_name_the_series() -> None:
    run = read_history([str(ROOT / "histories/gate/base.jsonl")])["runs"][0]
    template = run["cases"][0]
    big_cases: list[CaseRecord] = [
        {
            **template,
            "caseId": case_id,
            "tags": ["rt:big"],
            "outcome": "pass",
            "passes": 2**53 - 1,
            "failures": 0,
            "errors": 0,
        }
        for case_id in ("a", "b")
    ]
    summary = summarize_history([{**run, "cases": big_cases}])
    with pytest.raises(UnsafeCountError) as raised:
        summarize_tags(summary, "rt:")
    assert raised.value.context is not None
    assert run["evalName"] in raised.value.context


def test_a_lone_surrogate_of_the_prefix_is_a_json_escape_in_the_title() -> None:
    report: TagReport = {"prefix": "rt:\ud83d", "by": [], "series": []}
    assert render_tags(report, "text").splitlines()[0] == 'Tags starting with "rt:\\ud83d"'
