"""The shared pass-k product budget through the real command."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

import pytest

from trialkit.cli import _rates, main
from trialkit.cli._history.read import read_history
from trialkit.cli._history.types import CaseRecord, HistoryRun, RunPolicy
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.summary import summarize_history
from trialkit.cli._model.types import CompareOptions, SummaryOptions
from trialkit.cli._rates import PassKBudget, PassKLimitError, compare_pass_k, summarize_pass_k

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
FIXTURE = json.loads((ROOT / "pass-k-budget.json").read_text(encoding="utf-8"))
OVER = next(row for row in FIXTURE["cases"] if row["name"] == "one-product-over-limit")


def history(path: Path) -> str:
    common = {"schemaVersion": 1, "runId": path.stem, "time": "2026-11-01T10:00:00Z"}
    events: list[dict[str, Any]] = [
        {
            **common,
            "type": "RunStarted",
            "evalName": "budget",
            "dataset": {"id": "d", "hash": "h", "size": 1},
            "library": {"name": "fixture", "version": "1"},
            "policy": {"trials": 1, "verdict": "all", "earlyStop": False, "errorRetries": 0},
            "labels": {},
        },
        {**common, "type": "CaseStarted", "caseId": "expensive", "tags": []},
        {
            **common,
            "type": "CaseCompleted",
            "caseId": "expensive",
            "outcome": "pass",
            "passes": OVER["passes"],
            "failures": OVER["failures"],
            "errors": 0,
        },
        {**common, "type": "RunCompleted", "summary": {"ok": True}},
    ]
    path.write_bytes(("\n".join(json.dumps(event) for event in events) + "\n").encode("utf-8"))
    return str(path)


@pytest.mark.parametrize("command", ["report", "compare"])
def test_excessive_product_work_has_no_output(
    command: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    base = history(tmp_path / "base.jsonl")
    head = history(tmp_path / "head.jsonl")
    paths = [base] if command == "report" else [base, head]
    code = main([command, *paths, "--format=json", f"--k={OVER['k']}"])
    output = capsys.readouterr()
    assert code == 2
    assert output.out == ""
    for text in ("--k", str(OVER["k"]), str(FIXTURE["limit"]), "expensive", "reduce"):
        assert text in output.err


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["name"])
def test_product_iteration_counts(row: dict[str, Any]) -> None:
    record = cast(
        "CaseRecord",
        {
            "caseId": row["name"],
            "tags": [],
            "outcome": "pass",
            "passes": row["passes"],
            "failures": row["failures"],
            "errors": 0,
        },
    )
    budget = PassKBudget(row["terms"])
    budget.reserve([record], row["k"])
    assert budget.remaining == 0
    if row["terms"]:
        with pytest.raises(PassKLimitError, match="--k"):
            PassKBudget(row["terms"] - 1).reserve([record], row["k"])


def test_reserves_both_sides_before_products_and_skips_unavailable_cases(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def no_product(*args: int) -> float:
        raise AssertionError("product ran before the budget check")

    monkeypatch.setattr(_rates, "pass_at_k", no_product)
    monkeypatch.setattr(_rates, "pass_hat_k", no_product)
    record = cast(
        "CaseRecord",
        {
            "caseId": "paired",
            "tags": [],
            "outcome": "pass",
            "passes": 3,
            "failures": 0,
            "errors": 0,
        },
    )
    policy = cast(
        "RunPolicy", {"trials": 1, "verdict": "all", "earlyStop": False, "errorRetries": 0}
    )
    with pytest.raises(PassKLimitError, match="--k"):
        compare_pass_k([(record, record)], policy, policy, 3, PassKBudget(5))
    run = cast("HistoryRun", {"policy": policy, "cases": [record]})
    assert summarize_pass_k(run, 4, PassKBudget(0))["included"] == 0
    early = cast("HistoryRun", {**run, "policy": {**policy, "trials": 3, "earlyStop": True}})
    assert summarize_pass_k(early, 3, PassKBudget(0))["status"] == "not computed"


def test_budget_is_shared_across_series(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(_rates, "pass_at_k", lambda *_: 1.0)
    monkeypatch.setattr(_rates, "pass_hat_k", lambda *_: 1.0)
    source = read_history([history(tmp_path / "source.jsonl")])["runs"][0]

    def run(name: str, side: str, passes: int) -> HistoryRun:
        return {
            **source,
            "evalName": name,
            "runId": f"{side}-{name}",
            "cases": [{**record, "passes": passes, "failures": 0} for record in source["cases"]],
        }

    with pytest.raises(PassKLimitError, match="--k"):
        summarize_history(
            [run("A", "base", 600_000), run("B", "base", 600_000)],
            SummaryOptions(k=[600_000]),
        )
    with pytest.raises(PassKLimitError, match="--k"):
        compare_runs(
            [run("A", "base", 300_000), run("B", "base", 300_000)],
            [run("A", "head", 300_000), run("B", "head", 300_000)],
            CompareOptions(k=[300_000]),
        )
