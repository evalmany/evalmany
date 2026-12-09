"""How compare reads the reply models of a judge, from the shared fixture of both CLIs."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli._history.read import read_history
from trialkit.cli._model.compare import compare_runs

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
FIXTURE = json.loads((ROOT / "judge-reply-models.json").read_text(encoding="utf-8"))
SOURCE = [
    json.loads(line)
    for line in (ROOT / "histories/gate/base.jsonl").read_text(encoding="utf-8").splitlines()
    if json.loads(line)["runId"] == "a-base"
]


def _history(path: Path, name: str) -> list[Any]:
    """A run of one case whose trials are the cases of the fixture run: one score each."""
    run_id = name.replace(" ", "-")
    events = [{**event, "runId": run_id} for event in SOURCE]
    trials = [
        {
            "schemaVersion": 1,
            "runId": run_id,
            "time": "2026-11-01T10:00:01Z",
            "type": "TrialCompleted",
            "caseId": "a",
            "trial": index + 1,
            "outcome": "pass",
            "durationMs": 1,
            "scores": [
                {
                    "name": "faithfulness",
                    "version": "faithfulness-hybrid@1",
                    "value": 1,
                    "pass": True,
                    "data": {"judge": {**FIXTURE["judge"], **fields}},
                }
            ],
        }
        for index, fields in enumerate(FIXTURE["runs"][name])
    ]
    events[2:2] = trials
    path.write_text("\n".join(json.dumps(event) for event in events) + "\n", encoding="utf-8")
    history = read_history([str(path)])
    return list(history["runs"])


@pytest.mark.parametrize(
    "row", FIXTURE["comparisons"], ids=lambda row: f"{row['base']} -> {row['head']}"
)
def test_compares_the_reply_models_as_a_set_per_series(tmp_path: Path, row: dict[str, Any]) -> None:
    base = _history(tmp_path / "base.jsonl", row["base"])
    head = _history(tmp_path / "head.jsonl", row["head"])
    differences = compare_runs(base, head)["evals"][0]["differences"]
    assert differences == [{"kind": "judge", **difference} for difference in row["differences"]]
