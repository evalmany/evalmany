"""A selected run with a run-level error is no evidence for `compare` (`spec/cli.md`).

`spec/fixtures/cli/run-errors.json` gives the error and the diagnostic of each side. The
TypeScript CLI runs the same file.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main
from trialkit.cli._history.read import read_history
from trialkit.cli._model.compare import CompareError, compare_runs

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/cli/run-errors.json").read_text("utf-8")
)


def write_run(path: Path, run_id: str, *, broken: bool) -> None:
    summary: dict[str, Any] = {"ok": not broken}
    if broken:
        summary["error"] = FIXTURE["error"]
    events: list[dict[str, Any]] = [
        {
            "type": "RunStarted",
            "evalName": "check",
            "labels": {},
            "dataset": {"id": "one", "hash": "same", "size": 1},
            "library": {"name": "trialkit", "version": "0.1.0"},
            "policy": {"trials": 1, "verdict": "all", "earlyStop": True, "errorRetries": 0},
        },
        {"type": "CaseStarted", "caseId": "one", "tags": []},
        {"type": "TrialStarted", "caseId": "one", "trial": 1},
        {
            "type": "TrialCompleted",
            "caseId": "one",
            "trial": 1,
            "outcome": "pass",
            "scores": [],
            "durationMs": 0,
        },
        {
            "type": "CaseCompleted",
            "caseId": "one",
            "outcome": "pass",
            "passes": 1,
            "failures": 0,
            "errors": 0,
        },
        {"type": "RunCompleted", "summary": summary},
    ]
    lines = (
        json.dumps({"schemaVersion": 1, "runId": run_id, "time": "2026-10-01T00:00:00.000Z", **e})
        for e in events
    )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["side"])
def test_the_cli_refuses_a_run_with_a_run_error_on_either_side(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], row: dict[str, Any]
) -> None:
    base, head = tmp_path / "base.jsonl", tmp_path / "head.jsonl"
    write_run(base, "base-id", broken=row["side"] == "base")
    write_run(head, "head-id", broken=row["side"] == "head")

    code = main(["compare", str(base), str(head), *row["args"]])

    output = capsys.readouterr()
    assert (code, output.out, output.err) == (1, "", f"trialkit: {row['diagnostic']}\n")


def test_the_model_refuses_the_same_runs_and_the_message_has_no_recorded_text(
    tmp_path: Path,
) -> None:
    base, head = tmp_path / "base.jsonl", tmp_path / "head.jsonl"
    write_run(base, "base-id", broken=False)
    write_run(head, "head-id", broken=True)

    with pytest.raises(CompareError) as raised:
        compare_runs(read_history([str(base)])["runs"], read_history([str(head)])["runs"])

    assert FIXTURE["error"]["message"] not in str(raised.value)
    assert read_history([str(head)])["runs"][0]["errorClass"] == FIXTURE["error"]["errorClass"]


def test_a_run_without_a_run_error_compares_as_before(tmp_path: Path) -> None:
    base, head = tmp_path / "base.jsonl", tmp_path / "head.jsonl"
    write_run(base, "base-id", broken=False)
    write_run(head, "head-id", broken=False)

    result = compare_runs(read_history([str(base)])["runs"], read_history([str(head)])["runs"])

    assert result["failed"] is False
