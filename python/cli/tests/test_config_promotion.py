"""Selectors normalize pairing in the comparison model, not only the parser."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main
from trialkit.cli._history.read import read_history
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.types import CompareOptions

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ROWS: list[dict[str, Any]] = json.loads(
    (ROOT / "config-promotion.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("row", ROWS)
def test_model_and_command_pair_the_same_configs(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    paths: list[str] = []
    for side, color in [("base", "blue"), ("head", "green")]:
        config = {"cohort": "shared", "side": color}
        digest = (
            "sha256:"
            + hashlib.sha256(json.dumps(config, separators=(",", ":")).encode()).hexdigest()
        )
        events = [
            json.loads(line)
            for line in (ROOT / "replay-reports/passed.jsonl")
            .read_text(encoding="utf-8")
            .strip()
            .split("\n")
        ]
        for event in events:
            event["runId"] = side
            if event["type"] == "RunStarted":
                event.update(config=config, configHash=digest, labels={"model": "m"})
        path = tmp_path / f"{side}.jsonl"
        path.write_bytes(("\n".join(json.dumps(event) for event in events) + "\n").encode())
        paths.append(str(path))
    model = compare_runs(
        read_history(paths[:1])["runs"],
        read_history(paths[1:])["runs"],
        CompareOptions(
            by=row["by"],
            base_config=row["baseConfig"],
            head_config=row["headConfig"],
            gate_rate=False,
            min_coverage=0.5,
        ),
    )
    assert model["by"] == row["expectedBy"]
    assert len(model["evals"]) == row["compared"]
    if row["compared"]:
        assert model["evals"][0]["base"]["runId"] == "base"
        assert model["evals"][0]["head"]["runId"] == "head"
        assert model["coverage"]["ratio"] == 1
        assert not model["failed"]
    selectors = [
        part
        for flag, values in [
            ("--base-config", row["baseConfig"]),
            ("--head-config", row["headConfig"]),
        ]
        for value in values
        for part in (flag, value)
    ]
    assert main(
        [
            "compare",
            *paths,
            "--by",
            ",".join(row["by"]),
            *selectors,
            "--format",
            "json",
            "--fail-on-regression",
            "--no-gate-rate",
            "--min-coverage",
            "0.5",
        ]
    ) == (0 if row["compared"] else 1)
    assert json.loads(capsys.readouterr().out) == model
