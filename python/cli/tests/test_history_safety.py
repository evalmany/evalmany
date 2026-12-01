"""Unusable baseline evidence cannot become an absent or new series."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ROWS: list[dict[str, Any]] = json.loads(
    (ROOT / "input-preparation.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
def test_input_preparation(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    base = tmp_path / "base"
    if row["base"] != "missing":
        base.mkdir()
        (base / "bad.jsonl").write_bytes(b"not JSON\n")
        if row["base"] == "mixed":
            lines = (
                (ROOT / "histories/gate/base.jsonl").read_text(encoding="utf-8").strip().split("\n")
            )
            (base / "good.jsonl").write_bytes(
                (
                    "\n".join(line for line in lines if json.loads(line)["runId"] == "a-base")
                    + "\n"
                ).encode("utf-8")
            )
    args = [
        "compare",
        str(base),
        str(ROOT / "histories/gate/head-configured.jsonl"),
        "--format",
        "json",
        "--no-gate-rate",
    ]
    if row["allowMissing"]:
        args.append("--allow-missing-base")
    if row["gate"]:
        args.append("--fail-on-regression")
    assert main(args) == row["exitCode"]
    if row["gate"] and row["base"] != "missing":
        assert "unusable" in capsys.readouterr().err
