"""Finite metric samples must produce a finite, representable mean."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main
from trialkit.cli._history.read import read_history
from trialkit.cli._model.usage import changes, metric_means

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ROW: dict[str, Any] = json.loads((ROOT / "finite-metrics.json").read_text(encoding="utf-8"))


def test_finite_mean_in_reports_and_comparisons(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    paths: list[str] = []
    for index, values in enumerate([ROW["base"], ROW["head"]]):
        events: list[dict[str, Any]] = []
        for line in (
            (ROOT / "replay-reports/passed.jsonl").read_text(encoding="utf-8").strip().split("\n")
        ):
            event = {**json.loads(line), "runId": str(index)}
            events.append(event)
            if event["type"] == "CaseStarted":
                events.extend(
                    {
                        **event,
                        "type": "TrialCompleted",
                        "trial": trial + 1,
                        "outcome": "pass",
                        "scores": [],
                        "durationMs": 1,
                        "metrics": {"m": value},
                    }
                    for trial, value in enumerate(values)
                )
        path = tmp_path / f"{index}.jsonl"
        path.write_bytes(("\n".join(json.dumps(event) for event in events) + "\n").encode())
        paths.append(str(path))
    assert metric_means(read_history(paths[1:])["runs"]) == {"m": ROW["mean"]}
    for fmt in ("json", "markdown"):
        for command in ("report", "compare"):
            assert (
                main([command, *(paths if command == "compare" else paths[1:]), "--format", fmt])
                == 0
            )
            output = capsys.readouterr().out
            assert "Infinity" not in output
            if fmt == "json" and command == "compare":
                assert json.loads(output)["evals"][0]["metrics"]["m"]["head"] == ROW["mean"]


def test_known_overflowing_delta_is_not_unknown() -> None:
    with pytest.raises(OverflowError, match=r"m.*finite.*rescale"):
        changes({"m": ROW["overflowDelta"]["base"]}, {"m": ROW["overflowDelta"]["head"]})
