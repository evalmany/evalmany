"""The shared Fisher tail and its exact, bounded evaluation."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli._model._counts import UnsafeCountError
from trialkit.cli._model.stats import FisherLimitError, fall_p_value

ROOT = Path(__file__).resolve().parents[3]
ROWS = json.loads((ROOT / "spec/fixtures/cli/fisher-tail.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
def test_shared_fisher_tail(row: dict[str, Any]) -> None:
    if "error" in row:
        with pytest.raises((FisherLimitError, UnsafeCountError)) as raised:
            fall_p_value(row["base"], row["head"])
        assert str(raised.value) == row["error"]
    else:
        assert fall_p_value(row["base"], row["head"]) == row["pValue"]
