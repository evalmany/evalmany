"""`parse_time` reads the event times of `spec/fixtures/times.json`."""

import json
from datetime import datetime
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import run_eval
from evalmany.core.internal import parse_time
from python.core.tests.support import MemoryReporter, asynctest, scripted_eval

_ROWS: list[dict[str, Any]] = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/times.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("row", _ROWS, ids=lambda row: row["time"])
def test_shared_rows(row: dict[str, Any]) -> None:
    assert parse_time(row["time"]) == row["ms"]


@asynctest
async def test_reads_the_time_of_every_event_that_core_writes() -> None:
    reporter = MemoryReporter()
    definition, _ = scripted_eval({"a": ["pass"], "b": ["fail"]})
    await run_eval(definition, reporters=[reporter])
    assert len(reporter.events) > 4
    for event in reporter.events:
        parsed = parse_time(event["time"])
        assert parsed == round(datetime.fromisoformat(event["time"]).timestamp() * 1000)
