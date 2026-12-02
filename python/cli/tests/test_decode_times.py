"""Event times use the shared CLI date and date-time contract."""

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli._history.decode import InvalidEvent, decode_event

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
        if row["valid"]:
            assert decode_event(event) is not None
        else:
            with pytest.raises(InvalidEvent, match="invalid time"):
                decode_event(event)
