"""Workflow summaries count UTF-8 bytes, including their final newline."""

import json
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli._main import main

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/cli/summary-byte-budget.json").read_text(
        encoding="utf-8"
    )
)


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["name"])
def test_workflow_summary_byte_limit(row: dict[str, Any], tmp_path: Path) -> None:
    comparison = row["character"] * row["repeat"] + row["suffix"] + "\n"
    source = tmp_path / "comparison.md"
    output = tmp_path / "summary.md"
    source.write_bytes(comparison.encode("utf-8"))
    assert main(["_write-summary", str(source), str(output)]) == 0
    summary = output.read_text(encoding="utf-8")
    assert len(summary.encode("utf-8")) <= FIXTURE["limit"]
    assert summary.endswith("\n")
    assert "�" not in summary
    assert source.read_text(encoding="utf-8") == comparison
    if row["cut"]:
        assert "Download the comparison artifact" in summary
    else:
        assert summary == comparison
