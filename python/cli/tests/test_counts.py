"""Both CLIs reject count sums that binary64 cannot represent exactly."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli._model._counts import UnsafeCountError, add_counts, safe_count

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads((ROOT / "spec/fixtures/cli/safe-counts.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("row", FIXTURE["checks"])
def test_safe_count(row: dict[str, Any]) -> None:
    assert safe_count(row["value"]) is row["safe"]


@pytest.mark.parametrize("row", FIXTURE["sums"])
def test_count_sum(row: dict[str, Any]) -> None:
    if "error" not in row:
        assert add_counts(row["what"], *row["values"]) == row["result"]
        return
    with pytest.raises(UnsafeCountError) as raised:
        add_counts(row["what"], *row["values"])
    assert str(raised.value) == row["error"]
    assert raised.value.what == row["what"]
    assert raised.value.values == tuple(row["values"])
