"""Decimal-friendly histogram snapping is limited to binary64 roundoff."""

import json
from pathlib import Path

from trialkit.cli._history.read import read_history
from trialkit.cli._history.types import HistoryRun
from trialkit.cli._model.summary import summarize_history
from trialkit.cli._model.types import SummaryOptions

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ROWS = json.loads((ROOT / "histogram-boundaries.json").read_text(encoding="utf-8"))


def test_histogram_snaps_only_roundoff() -> None:
    source = read_history([str(ROOT / "replay-reports/passed.jsonl")])["runs"][0]
    for row in ROWS:
        run: HistoryRun = {**source, "scores": {"boundary": {"1": [row["value"]]}}}
        summary = summarize_history([run], SummaryOptions())
        bins = summary["evals"][0]["series"][0]["scoreDistributions"][0]["bins"]
        assert [bin["count"] for bin in bins] == [
            int(index == row["bin"]) for index in range(10)
        ], row["value"]
