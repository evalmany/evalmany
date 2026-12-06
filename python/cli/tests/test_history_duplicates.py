"""The shared duplicate-result rule applies to both CLI readers."""

import json
from pathlib import Path

import pytest

from trialkit.cli._history.read import read_history


@pytest.mark.parametrize("duplicate_cases", [True, False])
def test_duplicate_cases_skip_the_run_but_duplicate_checks_keep_the_last(
    tmp_path: Path, *, duplicate_cases: bool
) -> None:
    row = json.loads(
        (
            Path(__file__).resolve().parents[3]
            / "spec/fixtures/read-runs/cli-duplicate-results.json"
        ).read_text(encoding="utf-8")
    )
    common = {"schemaVersion": 1, "runId": "r", "time": "2026-11-01T00:00:00Z"}
    events = [
        {
            **common,
            "type": "RunStarted",
            "evalName": "a",
            "dataset": {"id": "d", "hash": "h", "size": 1},
            "library": {"name": "test", "version": "1"},
            "policy": {"trials": 1, "verdict": "all", "earlyStop": False, "errorRetries": 0},
            "labels": {},
        },
        *[
            {**common, "type": "CaseCompleted", **item}
            for item in (row["cases"] if duplicate_cases else row["cases"][:1])
        ],
        *[{**common, "type": "CheckCompleted", **item} for item in row["checks"]],
        {**common, "type": "RunCompleted", "summary": {"ok": True}},
    ]
    file = tmp_path / "run.jsonl"
    file.write_text("".join(f"{json.dumps(event)}\n" for event in events), encoding="utf-8")
    history = read_history([str(file)])
    assert len(history["warnings"]) == 1
    if duplicate_cases:
        assert 'duplicate case result "a"' in history["warnings"][0]
        assert history["runs"] == []
        assert history["files"][0]["status"] == "unusable"
    else:
        assert "duplicate set check name" in history["warnings"][0]
        assert [item["outcome"] for item in history["runs"][0]["checks"]] == [row["expectedCheck"]]
