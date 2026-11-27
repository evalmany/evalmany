"""Shared paired moments and bounded simulations with correlated repeated trials."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cli._model.stats import paired_change
from trialkit.core.stats import Rate, rate_difference

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ROWS = json.loads((ROOT / "paired-change.json").read_text(encoding="utf-8"))
SIMULATION = json.loads((ROOT / "paired-simulation.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
def test_shared_paired_case_moments(row: dict[str, Any]) -> None:
    pairs = [
        ({"passes": bp, "failures": bf}, {"passes": hp, "failures": hf})
        for bp, bf, hp, hf, count in row["groups"]
        for _ in range(count)
    ]
    result = paired_change(pairs)
    assert result["cases"] == row["cases"]
    assert result["change"] == row["change"]


def test_repeating_deterministic_trials_does_not_increase_sample_size() -> None:
    pairs = [
        ({"passes": 3, "failures": 0}, {"passes": 0 if i < 2 else 3, "failures": 3 if i < 2 else 0})
        for i in range(6)
    ]
    result = paired_change(pairs)
    assert result["cases"] == 6
    assert result["baseTrials"] == result["headTrials"] == 18
    assert result["base"] == 1
    assert result["head"] == 2 / 3
    interval = result["change"]
    assert interval is not None
    assert interval["high"] > 0
    repeated = [
        (
            {key: value * 10 for key, value in base.items()},
            {key: value * 10 for key, value in head.items()},
        )
        for base, head in pairs
    ]
    repeated_result = paired_change(repeated)
    assert repeated_result["cases"] == 6
    assert repeated_result["baseTrials"] == repeated_result["headTrials"] == 180
    assert repeated_result["change"] == interval
    assert rate_difference(Rate(12, 18), Rate(18, 18)).high < 0


def test_95_percent_case_coverage_and_power_69_4_or_84_25_percent() -> None:
    settings = SIMULATION
    seed: int = settings["seed"]

    def random() -> float:
        nonlocal seed
        seed = (seed * 1664525 + 1013904223) & 0xFFFFFFFF
        return seed / 4294967296

    def draw(high_probability: float) -> dict[str, int]:
        p = settings["high"] if random() < high_probability else settings["low"]
        passes = 0
        for _ in range(settings["trials"]):
            if random() < p:
                passes += 1
        return {"passes": passes, "failures": settings["trials"] - passes}

    for scenario in settings["scenarios"]:
        head_probability = scenario["headHighProbability"]
        covered = pooled_covered = detected = 0
        truth = (head_probability - settings["baseHighProbability"]) * (
            settings["high"] - settings["low"]
        )
        for _ in range(settings["runs"]):
            pairs = [
                (draw(settings["baseHighProbability"]), draw(head_probability))
                for _ in range(settings["cases"])
            ]
            result = paired_change(pairs)["change"]
            assert result is not None
            covered += result["low"] <= truth <= result["high"]
            detected += result["high"] < 0
            bp = sum(base["passes"] for base, _ in pairs)
            hp = sum(head["passes"] for _, head in pairs)
            n = settings["cases"] * settings["trials"]
            pooled = rate_difference(Rate(hp, n), Rate(bp, n))
            pooled_covered += pooled.low <= truth <= pooled.high
        assert (
            settings["minimumCoverage"] < covered / settings["runs"] < settings["maximumCoverage"]
        )
        assert pooled_covered / settings["runs"] < settings["maximumPooledCoverage"]
        assert (covered, pooled_covered, detected) == (
            scenario["pairedCovered"],
            scenario["pooledCovered"],
            scenario["detected"],
        )
        if truth < -0.25:
            assert detected / settings["runs"] > settings["minimumPower"]
