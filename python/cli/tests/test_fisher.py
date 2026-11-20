"""The shared Fisher tail and its exact, bounded evaluation."""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli._model._counts import UnsafeCountError
from trialkit.cli._model.stats import FisherLimitError, detectable_fall, fall_p_value
from trialkit.core.stats import Rate, rate_difference

ROOT = Path(__file__).resolve().parents[3]
ROWS = json.loads((ROOT / "spec/fixtures/cli/fisher-tail.json").read_text(encoding="utf-8"))
FALL_ROWS = json.loads(
    (ROOT / "spec/fixtures/cli/detectable-fall.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
def test_shared_fisher_tail(row: dict[str, Any]) -> None:
    if "error" in row:
        with pytest.raises((FisherLimitError, UnsafeCountError)) as raised:
            fall_p_value(row["base"], row["head"])
        assert str(raised.value) == row["error"]
    else:
        assert fall_p_value(row["base"], row["head"]) == row["pValue"]


@pytest.mark.parametrize("row", FALL_ROWS, ids=lambda row: row["name"])
def test_shared_detectable_fall_limit(row: dict[str, Any]) -> None:
    assert detectable_fall(Rate(**row["base"]), Rate(**row["head"])) == row["result"]


@pytest.mark.parametrize("head_trials", [50, 80])
def test_detectable_fall_with_counted_trials(head_trials: int) -> None:
    result = detectable_fall(Rate(40, 50), Rate(0, head_trials))
    assert isinstance(result, float)

    def power(head_rate: float) -> float:
        base = [math.comb(50, passes) * 0.8**passes * 0.2 ** (50 - passes) for passes in range(51)]
        head = [
            math.comb(head_trials, passes)
            * head_rate**passes
            * (1 - head_rate) ** (head_trials - passes)
            for passes in range(head_trials + 1)
        ]
        return sum(
            base[a] * head[b]
            for a in range(51)
            for b in range(head_trials + 1)
            if rate_difference(Rate(b, head_trials), Rate(a, 50)).high < 0
        )

    assert power(0.8 - result) >= 0.8
    assert power(0.8 - result + 0.001) < 0.8
