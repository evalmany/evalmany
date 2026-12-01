"""A recorded baseline stop is coverage failure, not complete preparation."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from trialkit.cli import main
from trialkit.cli._history.read import read_history
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.types import CompareOptions
from trialkit.cli._render.comparison import render_comparison

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli/histories/gate"


def path(name: str) -> str:
    return str(ROOT / f"budget-{name}.jsonl")


@pytest.mark.parametrize("accept", [False, True])
def test_genuine_stopped_baseline_fails_despite_full_observed_verdict_coverage(
    capsys: pytest.CaptureFixture[str], *, accept: bool
) -> None:
    base = read_history([path("stopped-base")])["runs"]
    head = read_history([path("complete-head")])["runs"]
    assert base[0]["stoppedBy"] == "tokenBudget"
    assert sum(item["outcome"] == "pass" for item in base[0]["cases"]) == 1
    result = compare_runs(base, head, CompareOptions(allow_dataset_change=accept, gate_rate=False))
    assert result["coverage"]["baseline"] == result["coverage"]["compared"] == 1
    assert result["coverage"]["ratio"] == 1
    assert result["failed"] is True
    assert result["failureCategories"] == ["coverage"]
    assert result["evals"][0]["failure"] is not None
    assert result["evals"][0]["failure"]["baseStoppedBy"] == "tokenBudget"
    for fmt in ("text", "markdown"):
        text = render_comparison(result, fmt)
        assert "the base run stopped early (tokenBudget)" in text
        assert "1 of 1 baseline case compared" in text
        assert "quality regression" not in text
    assert (
        main(
            [
                "compare",
                path("stopped-base"),
                path("complete-head"),
                "--fail-on-regression",
                "--no-gate-rate",
                "--allow-missing-base",
                "--format=json",
                *(["--allow-dataset-change"] if accept else []),
            ]
        )
        == 1
    )
    output = capsys.readouterr()
    assert "the base run stopped early (tokenBudget)" in output.err
    assert json.loads(output.out)["failureCategories"] == ["coverage"]
    removal = compare_runs(base, [], CompareOptions(allow_removed=["budget-probe"]))
    assert removal["failed"] is True
    assert "base run stopped early (tokenBudget)" in render_comparison(removal)


def test_completed_baseline_quality_failure_stays_comparable(
    capsys: pytest.CaptureFixture[str],
) -> None:
    base = read_history([path("quality-base")])["runs"]
    head = read_history([path("complete-head")])["runs"]
    assert base[0]["ok"] is False
    assert "stoppedBy" not in base[0]
    assert compare_runs(base, head)["failed"] is False
    assert (
        main(["compare", path("quality-base"), path("complete-head"), "--fail-on-regression"]) == 0
    )
    capsys.readouterr()
