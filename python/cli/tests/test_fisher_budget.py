"""Aggregate Fisher work is refused before any selected tail is enumerated."""

import json
from pathlib import Path
from typing import Any

import pytest

import trialkit.cli._model.compare as comparison
import trialkit.cli._model.stats as stats
from trialkit.cli._main import main

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ROW = json.loads((ROOT / "fisher-budget.json").read_text(encoding="utf-8"))


def test_aggregate_fisher_work_is_reserved_first(
    monkeypatch: pytest.MonkeyPatch, capsys: Any
) -> None:
    monkeypatch.setattr(stats, "_MAX_TERMS", ROW["budget"])
    calls: list[None] = []
    original = stats.fall_p_value

    def measured(base: Any, head: Any) -> float:
        calls.append(None)
        return original(base, head)

    monkeypatch.setattr(comparison, "fall_p_value", measured)
    args = [
        "compare",
        str(ROOT / "fisher-budget-base.jsonl"),
        str(ROOT / "fisher-budget-head.jsonl"),
        "--no-gate-rate",
    ]
    assert main(args) == 2
    captured = capsys.readouterr()
    assert captured.out == ""
    assert ROW["series"] in captured.err
    assert ROW["caseId"] in captured.err
    assert ROW["error"] in captured.err
    assert calls == []


def test_exact_tail_shortcut_has_no_work_charge() -> None:
    base = {"passes": 0, "failures": 10000000}
    head = {"passes": 10000000, "failures": 0}
    stats.FisherBudget(0).reserve(base, head, "exact shortcut")
    assert stats.fall_p_value(base, head) == 1
