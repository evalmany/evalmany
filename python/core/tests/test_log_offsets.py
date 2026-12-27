"""The shared clock-difference rows pin recorded log offsets in both languages."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from evalmany.core import TrialContext
from python.core.tests.support import read_spec


@pytest.mark.parametrize(
    "row", read_spec("fixtures/log-offsets.json")["cases"], ids=lambda row: row["why"]
)
def test_recorded_log_offset(row: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    sent: list[dict[str, Any]] = []
    elapsed_ms = row["elapsedMs"]
    monkeypatch.setattr(
        "evalmany.core._context.time",
        SimpleNamespace(perf_counter=lambda: elapsed_ms / 1000),
    )
    ctx = TrialContext("case", 1, lambda _name, value: sent.append(value), _origin=0.0)
    ctx.log("started")
    assert sent[0]["offsetMs"] == row["offsetMs"]
