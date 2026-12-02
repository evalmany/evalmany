"""Shared genuine histories preserve verdicts without inventing missing trials."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main
from trialkit.cli._history.read import read_history
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.types import CompareOptions
from trialkit.cli._render.comparison import render_comparison
from trialkit.core import (
    AtLeast,
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    Verdict,
    jsonl_file,
    run_eval,
    scorer,
)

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
    categories: list[str] = []
    if not row["complete"]:
        categories.append("coverage")
        assert series["rates"]["paired"]["change"] is None
        reason = series["rates"]["paired"]["reason"]
        assert f'{side} case "c0": 1 of 3 counted trials' in reason
        assert f'{side} case "c5": 1 of 3 counted trials' in reason
        failure = series["failure"]
        assert failure is not None
        assert failure["partialTrials"] == reason
        for fmt in ("text", "markdown"):
            text = render_comparison(result, fmt)
            assert "1 of 3 counted trials" in text
            assert "quality regression" not in text
    else:
        if not disabled and side == "base":
            categories.append("quality-regression")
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


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, _ctx: TrialContext) -> ScoreValue:
    passed = case.expected == output
    return ScoreValue(float(passed), passed=passed)


def _record(
    path: Path,
    script: dict[str, list[str]],
    *,
    trials: int,
    early_stop: bool,
    verdict: Verdict,
) -> None:
    async def task(case_id: str, ctx: TrialContext) -> str:
        step = script[case_id][ctx.trial - 1]
        if step == "skip":
            ctx.skip("no observation")
        return "right" if step == "pass" else "wrong"

    cases = [
        EvalCase(
            id=case_id,
            input=case_id,
            expected="right",
            tags=["regression"] if case_id == FIXTURE["flip"]["short"] else [],
        )
        for case_id in script
    ]
    definition = EvalDefinition(
        name="sampling",
        dataset=Dataset(id="sampling", cases=cases),
        scorers=[exact],
        task=task,
        trials=trials,
        early_stop=early_stop,
        verdict=verdict,
    )
    result = asyncio.run(run_eval(definition, reporters=[jsonl_file(path=path)]))
    assert not result.reporter_errors


@pytest.mark.parametrize("row", FIXTURE["comparePolicies"], ids=lambda row: row["name"])
def test_policy_precedence_and_requested_counts(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    before, after = tmp_path / "base.jsonl", tmp_path / "head.jsonl"
    for path, sample in ((before, row["base"]), (after, row["head"])):
        _record(
            path,
            {"sample": sample["steps"]},
            trials=sample["trials"],
            early_stop=sample["earlyStop"],
            verdict=AtLeast(1),
        )
    assert main(["compare", str(before), str(after), "--fail-on-regression", "--format=json"]) == 0
    series = json.loads(capsys.readouterr().out)["evals"][0]
    assert series["coverage"]["compared"] == series["coverage"]["baseline"] == 1
    assert series["coverage"]["ratio"] == 1
    assert series["failure"] is None
    rates = series["rates"]["paired"]
    assert rates["baseTrials"] == row["base"]["observed"]
    assert rates["headTrials"] == row["head"]["observed"]
    assert (rates["change"] is None) is row["apart"]
    if row["apart"]:
        assert "stopping depends on the outcomes" in rates["reason"]


def test_a_short_tagged_flip_gates_without_fisher_evidence(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    flip = FIXTURE["flip"]
    short, complete, trials = flip["short"], flip["complete"], flip["trials"]
    before, after = tmp_path / "base.jsonl", tmp_path / "head.jsonl"
    passing = ["pass"] * trials
    _record(
        before, {short: passing, complete: passing}, trials=trials, early_stop=False, verdict="all"
    )
    _record(
        after,
        {short: flip["shortHead"], complete: ["fail"] * trials},
        trials=trials,
        early_stop=False,
        verdict="all",
    )
    base = read_history([str(before)])["runs"]
    head = read_history([str(after)])["runs"]
    result = compare_runs(base, head, CompareOptions(gate_rate=False, gate_flips="none"))
    flips = {value["caseId"]: value for value in result["evals"][0]["flips"]}
    assert flips[short]["head"]["outcome"] == "fail"
    assert flips[short]["head"]["failures"] == 1
    assert "pValue" not in flips[short]
    assert flips[complete]["pValue"] < 0.05
    assert result["failureCategories"] == ["coverage"]
    assert "flipped, low Fisher p" in render_comparison(result)
    assert (
        main(
            [
                "compare",
                str(before),
                str(after),
                "--fail-on-regression",
                "--no-gate-rate",
                "--format=json",
            ]
        )
        == 1
    )
    assert json.loads(capsys.readouterr().out)["failureCategories"] == [
        "quality-regression",
        "coverage",
    ]
