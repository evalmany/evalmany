"""Statistical decisions through the shared fixtures and decoded score histories."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

import pytest

from trialkit.cli._history.read import read_history
from trialkit.cli._history.types import HistoryRun
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.pairwise import case_interval
from trialkit.cli._model.summary import summarize_history
from trialkit.cli._model.types import CompareOptions, SummaryOptions
from trialkit.core import wilson
from trialkit.core.util import score_interval

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures"


def _fixture_run() -> HistoryRun:
    return read_history([str(ROOT / "cli/histories/gate/base.jsonl")])["runs"][0]


def test_pairwise_case_intervals_account_for_clusters_and_unequal_weights() -> None:
    clustered = case_interval([(10, 10), (0, 10)])
    independent = wilson(10, 20)
    assert clustered["low"] < independent.low
    assert clustered["high"] > independent.high
    assert case_interval([]) == {"low": 0, "high": 1}
    for value in (0, 5):
        boundary = case_interval([(value, 5)] * 20)
        expected = wilson(0 if value == 0 else 20, 20)
        assert boundary == {"low": expected.low, "high": expected.high}
    one = wilson(1, 1)
    assert case_interval([(5, 5)]) == {"low": one.low, "high": one.high}
    unequal = score_interval(1, 36 / 26)
    assert case_interval([(1, 1), (5, 5)]) == {"low": unequal.low, "high": unequal.high}


def test_comparison_pass_k_uses_only_cases_eligible_on_both_sides() -> None:
    aggregate = json.loads((ROOT / "pass-at-k.json").read_text(encoding="utf-8"))["aggregate"]
    original = _fixture_run()
    cases = [
        {**item, "caseId": str(index), "tags": [], "errors": int(item["outcome"] == "error")}
        for index, item in enumerate(aggregate["cases"])
    ]
    before = cast(
        "HistoryRun",
        {
            **original,
            "runId": "base-k",
            "dataset": {**original["dataset"], "size": len(cases)},
            "cases": cases,
        },
    )
    changed = [
        {
            **item,
            **({"passes": 4, "failures": 1} if index == 0 else {}),
            **({"passes": 1, "failures": 0} if index == 1 else {}),
            **({"passes": 1, "failures": 1} if index == 2 else {}),
        }
        for index, item in enumerate(cases)
    ]
    after = cast("HistoryRun", {**before, "runId": "head-k", "cases": changed})
    result = compare_runs([before], [after], CompareOptions(k=[2]))
    estimate = result["evals"][0]["passK"][0]
    assert (estimate["included"], estimate["excluded"]) == (2, 2)
    assert estimate["base"]["passAtK"] == pytest.approx(0.45)
    assert estimate["base"]["passHatK"] == pytest.approx(0.15)
    assert estimate["head"]["passAtK"] == pytest.approx(1)
    assert estimate["head"]["passHatK"] == pytest.approx(0.3)
    assert estimate["base"]["trials"] == 7
    assert estimate["head"]["trials"] == 7
    assert estimate["change"]["passAtK"] == pytest.approx(0.55)
    assert "fewer than k" in estimate["cases"][1]["base"]["reason"]
    assert "outcome" in estimate["cases"][4]["base"]["reason"]
    assert result["failed"] == compare_runs([before], [after])["failed"]


def _score(
    label: str, *, agreement: bool | None = True, version: str = "preference@1"
) -> dict[str, Any]:
    data: dict[str, Any] = {"label": label}
    if agreement is not None:
        data["orderConsistent"] = agreement
    return {
        "name": "preference",
        "version": version,
        "value": 0.5,
        "pass": True,
        "data": data,
    }


def _history(path: Path, side: str, *, errored: bool = False, version: str = "preference@1") -> str:
    common = {"schemaVersion": 1, "runId": side, "time": "2026-11-01T10:00:00.000Z"}
    labels = {
        "shared": ("candidate", True),
        "changed": ("candidate" if side == "base" else "tie", True),
        "base-only": ("candidate" if side == "base" else "unknown", True),
        "head-only": ("unknown" if side == "base" else "tie", True),
        "no-agreement": ("tie", None),
        "unknown": ("unknown", True),
    }
    events: list[dict[str, Any]] = [
        {
            **common,
            "type": "RunStarted",
            "evalName": "pairwise",
            "labels": {"model": "m"},
            "dataset": {"id": "cases", "hash": "sha256:" + "a" * 64, "size": len(labels)},
            "policy": {"trials": 1, "verdict": "all", "earlyStop": False, "errorRetries": 0},
            "library": {"name": "trialkit-core", "version": "1"},
        }
    ]
    for case_id, (label, agreement) in labels.items():
        failed = errored and side == "head" and case_id == "shared"
        input_hash = "sha256:" + ("b" if side == "head" and case_id == "changed" else "a") * 64
        events.extend(
            [
                {**common, "type": "CaseStarted", "caseId": case_id, "tags": []},
                {**common, "type": "TrialStarted", "caseId": case_id, "trial": 1},
                {
                    **common,
                    "type": "TrialCompleted",
                    "caseId": case_id,
                    "trial": 1,
                    "outcome": "error" if failed else "pass",
                    "durationMs": 1,
                    "scores": [_score(label, agreement=agreement, version=version)],
                },
                {
                    **common,
                    "type": "CaseCompleted",
                    "caseId": case_id,
                    "outcome": "error" if failed else "pass",
                    "passes": 0 if failed else 1,
                    "failures": 0,
                    "errors": 1 if failed else 0,
                    "inputHash": input_hash,
                },
            ]
        )
    events.append({**common, "type": "RunCompleted", "summary": {"ok": not errored}})
    path.write_text("\n".join(json.dumps(event) for event in events) + "\n", encoding="utf-8")
    return str(path)


def _read(path: str) -> HistoryRun:
    history = read_history([path])
    assert history["warnings"] == []
    return history["runs"][0]


def test_pairwise_uses_only_shared_scored_inputs_and_known_agreement(tmp_path: Path) -> None:
    before = _read(_history(tmp_path / "base.jsonl", "base"))
    after = _read(_history(tmp_path / "head.jsonl", "head"))
    result = compare_runs([before], [after], CompareOptions(gate_rate=False))
    series = result["evals"][0]
    pairwise = series["pairwise"][0]
    assert pairwise["comparedCases"] == 2
    assert (pairwise["baseExcluded"], pairwise["headExcluded"]) == (2, 2)
    assert [case["caseId"] for case in pairwise["base"]["cases"]] == ["shared", "no-agreement"]
    assert pairwise["base"]["candidate"] == 1
    assert pairwise["base"]["tie"] == 1
    assert pairwise["base"]["orderReported"] == 1
    assert pairwise["base"]["notWorseRate"] == 1
    assert pairwise["base"]["candidateShareInterval"]["low"] < 0.75
    assert series["failure"] is None
    assert result["failed"] is False


def test_pairwise_scorer_versions_must_match(tmp_path: Path) -> None:
    before = _read(_history(tmp_path / "base.jsonl", "base"))
    after = _read(_history(tmp_path / "head.jsonl", "head", version="preference@2"))
    result = compare_runs([before], [after], CompareOptions(gate_rate=False))
    pairwise = result["evals"][0]["pairwise"]
    assert [item["version"] for item in pairwise] == ["preference@1", "preference@2"]
    assert [item["comparedCases"] for item in pairwise] == [0, 0]
    assert [item["reason"] for item in pairwise] == ["scorer absent on one side"] * 2
    assert result["failed"] is False


def test_pairwise_keeps_a_score_written_before_a_later_scorer_error(tmp_path: Path) -> None:
    before = _read(_history(tmp_path / "base.jsonl", "base"))
    after = _read(_history(tmp_path / "head.jsonl", "head", errored=True))
    pair = after["pairwise"][0]
    assert next(item for item in pair["cases"] if item["caseId"] == "shared")["candidate"] == 1
    result = compare_runs([before], [after], CompareOptions(gate_rate=False))
    series = result["evals"][0]
    assert series["pairwise"][0]["comparedCases"] == 2
    assert series["failureCategories"] == ["errors-unclassified", "coverage"]
    assert series["failure"] is not None
    assert series["failure"]["errored"] == ["shared"]
    without_pairs = cast("HistoryRun", {**after})
    del without_pairs["pairwise"]
    assert (
        compare_runs([before], [without_pairs], CompareOptions(gate_rate=False))[
            "failureCategories"
        ]
        == result["failureCategories"]
    )


def test_histogram_boundaries_ignore_incomplete_runs() -> None:
    source = _fixture_run()
    values = [index / 10 for index in range(10)] + [1, 0.1 + 0.7]
    completed = cast(
        "HistoryRun", {**source, "runId": "complete", "scores": {"score": {"1": values}}}
    )
    incomplete = cast(
        "HistoryRun",
        {
            **source,
            "runId": "partial",
            "completed": False,
            "ok": None,
            "scores": {"score": {"1": [0.5] * 20}},
        },
    )
    summary = summarize_history([completed, incomplete], SummaryOptions(by=[]))
    bins = summary["evals"][0]["series"][0]["scoreDistributions"][0]["bins"]
    assert [item["count"] for item in bins] == [1, 1, 1, 1, 1, 1, 1, 1, 2, 2]
    assert bins[0]["label"] == "[0.0, 0.1)"
    assert bins[-1]["label"] == "[0.9, 1.0]"


@pytest.mark.parametrize("changed", [False, True])
def test_report_compares_against_previous_completed_run_not_incomplete_middle(
    *, changed: bool
) -> None:
    source = _fixture_run()
    odd_dataset = {**source["dataset"], "hash": "sha256:odd"}
    odd_policy = {**source["policy"], "trials": 5}
    first = cast("HistoryRun", {**source, "runId": "A", "time": "2026-11-01T01:00:00Z"})
    middle = cast(
        "HistoryRun",
        {
            **source,
            "runId": "B",
            "time": "2026-11-01T02:00:00Z",
            "completed": False,
            "ok": None,
            "dataset": odd_dataset,
            "policy": odd_policy,
        },
    )
    final = cast(
        "HistoryRun",
        {
            **source,
            "runId": "C",
            "time": "2026-11-01T03:00:00Z",
            **({"dataset": odd_dataset, "policy": odd_policy} if changed else {}),
        },
    )
    series = summarize_history([first, middle, final], SummaryOptions(by=[]))["evals"][0]["series"][
        0
    ]
    assert [run["datasetChanged"] for run in series["runs"]] == [False, False, changed]
    assert bool(series["runs"][2]["policyChanges"]) is changed
    assert series["flips"] is not None
    assert series["flips"]["previousRunId"] == "A"
    assert series["flips"]["latestRunId"] == "C"
