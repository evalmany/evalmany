"""Scorer identity components cannot collide at their display delimiter."""

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli._history.read import read_history
from trialkit.cli._model.summary import summarize_history
from trialkit.cli._model.types import SummaryOptions


def test_delimiter_containing_scorers_stay_separate() -> None:
    runs = read_history(
        [str(Path(__file__).resolve().parents[3] / "spec/fixtures/cli/scorer-identity.jsonl")]
    )["runs"]
    summary = summarize_history(runs, SummaryOptions())
    rows = summary["evals"][0]["series"][0]["scoreDistributions"]
    assert [row["scorer"] for row in rows] == ["review%40grade@v1", "review@grade%40v1"]
    assert [[bin["count"] for bin in row["bins"]] for row in rows] == [
        [1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    ]
    report = json.dumps(summary)
    assert "review%40grade@v1" in report
    assert "review@grade%40v1" in report


ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
LABEL_CASES = json.loads((ROOT / "scorer-labels.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("row", LABEL_CASES, ids=lambda row: row["name"])
def test_scorer_labels_only_escape_collisions(row: dict[str, Any], tmp_path: Path) -> None:
    source = (ROOT / "scorer-identity.jsonl").read_text(encoding="utf-8")
    events = [json.loads(line) for line in source.splitlines()]
    for event in events:
        if event["type"] == "TrialCompleted":
            event["scores"] = row["scores"]
    path = tmp_path / "history.jsonl"
    path.write_bytes(("\n".join(json.dumps(event) for event in events) + "\n").encode("utf-8"))
    runs = read_history([str(path)])["runs"]
    summary = summarize_history(runs, SummaryOptions())
    distributions = summary["evals"][0]["series"][0]["scoreDistributions"]
    assert [distribution["scorer"] for distribution in distributions] == row["labels"]
    for score in row["scores"]:
        assert runs[0]["scores"][score["name"]][score["version"]] == [score["value"]]
    totals = [sum(bin["count"] for bin in distribution["bins"]) for distribution in distributions]
    assert totals == [1] * len(row["labels"])
    for label in row["labels"]:
        assert label in json.dumps(summary)
