"""Event times use the shared CLI date and date-time contract."""

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli._history.decode import invalid_fields

_ROWS = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/read-runs/cli-times.json").read_text(
        encoding="utf-8"
    )
)


@pytest.mark.parametrize("row", _ROWS, ids=lambda row: row["time"])
def test_event_times(row: dict[str, Any]) -> None:
    common = {"runId": "r", "time": row["time"]}
    start = {
        **common,
        "type": "RunStarted",
        "evalName": "a",
        "dataset": {"id": "d", "hash": "h", "size": 1},
        "policy": {"trials": 1, "verdict": "all", "earlyStop": False, "errorRetries": 0},
        "labels": {},
    }
    end = {**common, "type": "RunCompleted", "summary": {"ok": True}}
    for event in (start, end):
        problem = invalid_fields(event)
        assert (problem is None) is row["valid"]
        if problem is not None:
            assert "invalid time" in problem
