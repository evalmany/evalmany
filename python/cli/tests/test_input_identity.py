"""Known different inputs are not same-input flips or variability."""

from pathlib import Path

from evalmany.cli._history.read import read_history
from evalmany.cli._model.compare import compare_runs
from evalmany.cli._model.summary import summarize_history
from evalmany.cli._model.types import SummaryOptions
from evalmany.cli._render.report import render_report


def test_known_input_change_is_separate() -> None:
    path = Path(__file__).resolve().parents[3] / "spec/fixtures/cli/case-input-change.jsonl"
    runs = read_history([str(path)])["runs"]
    summary = summarize_history(runs, SummaryOptions())
    series = summary["evals"][0]["series"][0]
    flips = series["flips"]
    assert flips is not None
    assert flips.get("inputChanged") == ["a"]
    assert [case["caseId"] for case in flips["cases"]] == ["b", "c"]
    assert [bin["count"] for bin in series["caseConsistency"]] == [1, 0, 2, 0, 0, 1]
    assert "Input changed: a" in render_report(summary, lambda _: None)
    compared = compare_runs(runs[:1], runs[1:])["evals"][0]
    assert compared["cases"]["inputChanged"] == ["a"]
    assert [case["caseId"] for case in compared["flips"]] == ["b", "c"]
