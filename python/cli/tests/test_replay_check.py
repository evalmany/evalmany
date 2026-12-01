"""Native runner reports must not hide an incomplete baseline replay."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli import main

FIXTURES = Path(__file__).resolve().parents[3] / "spec/fixtures/cli/replay-reports"
ROWS: list[dict[str, Any]] = json.loads((FIXTURES / "cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize(
    "row", ROWS, ids=lambda row: f"{row['runner']}@{row['version']}-{row['kind']}"
)
def test_replay_report(row: dict[str, Any], tmp_path: Path) -> None:
    output = tmp_path / "comparison.md"
    output.write_text("Comparison first.\n", encoding="utf-8")
    history = FIXTURES / ("failed.jsonl" if row["accepted"] else "passed.jsonl")
    code = main(
        [
            "_check-replay",
            row["runner"],
            str(row["exitCode"]),
            str(FIXTURES / row["report"]),
            str(history),
            "base",
            str(output),
        ]
    )
    assert code == (0 if row["accepted"] else 1)
    text = output.read_text(encoding="utf-8")
    assert text.startswith("Comparison first.\n")
    assert ("Runner failure" in text) is not row["accepted"]


@pytest.mark.parametrize("runner", ["vitest", "jest", "node-test"])
def test_missing_and_truncated_reports(runner: str, tmp_path: Path) -> None:
    report = tmp_path / "report"
    for content in [None, '{"testResults": [']:
        if content is not None:
            report.write_text(content, encoding="utf-8")
        output = tmp_path / "comparison.md"
        assert (
            main(
                [
                    "_check-replay",
                    runner,
                    "1",
                    str(report),
                    str(FIXTURES / "failed.jsonl"),
                    "base",
                    str(output),
                ]
            )
            == 1
        )
        assert "Runner failure" in output.read_text(encoding="utf-8")


@pytest.mark.parametrize("status", range(6))
def test_pytest_exit_status(status: int, tmp_path: Path) -> None:
    assert main(
        [
            "_check-replay",
            "pytest",
            str(status),
            "-",
            str(FIXTURES / "failed.jsonl"),
            "base",
            str(tmp_path / "comparison.md"),
        ]
    ) == (0 if status <= 1 else 1)
