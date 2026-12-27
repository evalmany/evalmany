"""Tests of `spec/fixtures/python-run.jsonl`, which the TypeScript tests read with `readRuns`."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

from python.core.tests.sample import SAMPLE, normalized, write_sample
from python.core.tests.support import assert_valid_event


def test_the_committed_sample_is_what_the_implementation_writes_now(tmp_path: Path) -> None:
    asyncio.run(write_sample(tmp_path / "run.jsonl"))
    regenerated = (tmp_path / "run.jsonl").read_text("utf-8")
    assert normalized(regenerated) == normalized(SAMPLE.read_text("utf-8"))


def test_the_sample_has_every_kind_of_event_and_every_outcome() -> None:
    events = [json.loads(line) for line in SAMPLE.read_text("utf-8").splitlines()]
    for event in events:
        assert_valid_event(event)
    assert {event["type"] for event in events} == {
        "RunStarted",
        "CaseStarted",
        "TrialStarted",
        "TrialCompleted",
        "AttachmentAdded",
        "CaseCompleted",
        "CheckCompleted",
        "RunCompleted",
    }
    assert {e["outcome"] for e in events if e["type"] == "CaseCompleted"} == {
        "pass",
        "fail",
        "error",
        "skip",
        "xfail",
        "xpass",
    }
    assert events[0]["library"]["name"] == "evalmany-core"
    assert events[0]["labels"] == {"model": "fake:model", "commit": "abc123"}


def test_the_sample_has_no_stack_trace_and_no_path_of_a_machine() -> None:
    text = SAMPLE.read_text("utf-8")
    assert '"stack"' not in text
    assert "\r" not in text
    assert "Traceback" not in text
