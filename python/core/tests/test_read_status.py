"""File status stays separate from warnings and run selection."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import read_runs

SPEC = Path(__file__).resolve().parents[3] / "spec/fixtures"
ROWS: list[dict[str, Any]] = json.loads((SPEC / "read-status.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
def test_file_status(row: dict[str, Any], tmp_path: Path) -> None:
    path = tmp_path / "events.jsonl"
    text = row["text"] if "text" in row else (SPEC / row["file"]).read_text(encoding="utf-8")
    path.write_bytes(text.encode("utf-8"))
    found = next(read_runs([path]))
    assert found.status == row["status"]
