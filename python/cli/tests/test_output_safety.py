"""Report output must not replace any discovered source file."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from trialkit.cli import main

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ALIASES: list[str] = json.loads((ROOT / "output-aliases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("command", ["report", "compare"])
@pytest.mark.parametrize("alias", ALIASES)
def test_source_bytes_survive(
    command: str, alias: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    source = tmp_path / "history.jsonl"
    before = (ROOT / "replay-reports/passed.jsonl").read_bytes()
    source.write_bytes(before)
    head = tmp_path / "head.txt"
    head.write_bytes(before.replace(b'"recorded"', b'"head"'))
    (tmp_path / "child").mkdir()
    output = str(source)
    if alias == "second-spelling":
        output = f"{tmp_path}/child/../history.jsonl"
    if alias == "hard-link":
        output = str(tmp_path / "alias.html")
        os.link(source, output)
    input_path = str(tmp_path) if alias == "directory-input" else str(source)
    args = [
        command,
        input_path,
        *([str(head)] if command == "compare" else []),
        "--format",
        "json",
        "--out",
        output,
    ]
    assert main(args) == 2
    assert "--out" in capsys.readouterr().err
    assert source.read_bytes() == before


def test_separate_report_in_input_directory(tmp_path: Path) -> None:
    (tmp_path / "history.jsonl").write_bytes((ROOT / "replay-reports/passed.jsonl").read_bytes())
    output = tmp_path / "report.md"
    assert main(["report", str(tmp_path), "--format", "markdown", "--out", str(output)]) == 0
    assert "probe" in output.read_text(encoding="utf-8")
