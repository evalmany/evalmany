"""Shared genuine histories preserve verdicts without inventing missing trials."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main
from trialkit.cli._history.read import read_history
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.types import CompareOptions
from trialkit.cli._render.comparison import render_comparison

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures"
FIXTURE = json.loads((ROOT / "trial-rate-completeness.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("row", FIXTURE["rows"], ids=lambda row: str(row["steps"]))
@pytest.mark.parametrize("side", ["base", "head"])
@pytest.mark.parametrize("disabled", [False, True])
def test_shared_short_trial_samples(
    row: dict[str, Any], side: str, capsys: pytest.CaptureFixture[str], *, disabled: bool
) -> None:
    sample = str(ROOT / row["history"])
    reference = str(ROOT / FIXTURE["comparison"]["referenceHistory"])
    base_path, head_path = (sample, reference) if side == "base" else (reference, sample)
    base = read_history([base_path])["runs"]
    head = read_history([head_path])["runs"]
    result = compare_runs(base, head, CompareOptions(gate_rate=not disabled))
    series = result["evals"][0]
    assert result["coverage"]["compared"] == result["coverage"]["baseline"] == 6
    assert result["coverage"]["ratio"] == 1
    assert series["flips"] == []
    assert series["rates"]["cases"]["base"] is not None
    assert series["rates"]["cases"]["base"]["passes"] == 6
    assert series["rates"]["cases"]["head"] is not None
    assert series["rates"]["cases"]["head"]["passes"] == 6
    rate = (
        series["rates"]["trials"]["base"] if side == "base" else series["rates"]["trials"]["head"]
    )
    assert rate is not None
    assert rate["n"] == FIXTURE["comparison"]["cases"] * row["observed"]
    categories = (
        []
        if disabled
        else (
            (["quality-regression"] if side == "base" else []) if row["complete"] else ["coverage"]
        )
    )
    if not row["complete"]:
        assert series["rates"]["paired"]["change"] is None
        reason = series["rates"]["paired"]["reason"]
        assert f'{side} case "c0": 1 of 3 counted trials' in reason
        assert f'{side} case "c5": 1 of 3 counted trials' in reason
        failure = series["failure"]
        assert (failure.get("partialTrials") if failure else None) == (None if disabled else reason)
        for fmt in ("text", "markdown"):
            text = render_comparison(result, fmt)
            assert "1 of 3 counted trials" in text
            assert "quality regression" not in text
    else:
        assert series["rates"]["paired"]["change"] is not None
        assert "reason" not in series["rates"]["paired"]
    assert result["failureCategories"] == categories
    assert main(
        [
            "compare",
            base_path,
            head_path,
            "--fail-on-regression",
            "--format=json",
            *(["--no-gate-rate"] if disabled else []),
        ]
    ) == int(bool(categories))
    output = capsys.readouterr()
    assert json.loads(output.out)["failureCategories"] == categories


@pytest.mark.parametrize("side", ["base", "head"])
def test_each_side_uses_its_own_requested_trial_count(side: str) -> None:
    sample = read_history([str(ROOT / FIXTURE["rows"][0]["history"])])["runs"]
    reference = read_history([str(ROOT / FIXTURE["comparison"]["referenceHistory"])])["runs"]
    sample[0]["policy"] = {**sample[0]["policy"], "trials": 1}
    result = compare_runs(sample, reference) if side == "base" else compare_runs(reference, sample)
    assert result["evals"][0]["rates"]["paired"]["change"] is not None
    failure = result["evals"][0]["failure"]
    assert failure is None or "partialTrials" not in failure
