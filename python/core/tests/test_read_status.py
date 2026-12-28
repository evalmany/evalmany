"""File status stays separate from warnings and run selection."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import read_runs

SPEC = Path(__file__).resolve().parents[3] / "spec/fixtures"
ROWS: list[dict[str, Any]] = json.loads((SPEC / "read-status.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
def test_file_status(row: dict[str, Any], tmp_path: Path) -> None:
    path = tmp_path / "events.jsonl"
    text = row["text"] if "text" in row else (SPEC / row["file"]).read_text(encoding="utf-8")
    path.write_bytes(text.encode("utf-8"))
    paths = [path]
    if row.get("duplicate"):
        first = tmp_path / "before.jsonl"
        first.write_bytes(text.encode("utf-8"))
        paths.insert(0, first)
    found = list(
        read_runs(
            paths,
            check=lambda event: (
                row.get("rejectCompletion") if event["type"] == "RunCompleted" else None
            ),
        )
    )[-1]
    if row.get("duplicate"):
        assert not found.runs
    assert found.status == row["status"]
    expected = row.get("unreadTail")
    tail = found.unread_tail
    if expected is None:
        assert tail is None
    else:
        assert tail is not None
        assert (tail.line, tail.reason) == (expected["line"], expected["reason"])
