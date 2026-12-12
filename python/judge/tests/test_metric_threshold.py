"""The threshold option of a decision verdict metric, from the shared fixture."""

from __future__ import annotations

import asyncio
import inspect
import json
from collections.abc import Coroutine
from pathlib import Path
from typing import Any, cast

import pytest

import trialkit.judge.metrics as metrics
from trialkit.core import DecisionReply, EvalCase, ScoreValue, from_decision_function
from trialkit.core.testing import trial_context
from trialkit.judge import ModelReply, from_function, metric_judge
from trialkit.judge._metric_decisions import SETS

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads(
    (ROOT / "spec/fixtures/decisions/metric-threshold.json").read_text(encoding="utf-8")
)


def metric_of(name: str) -> Any:
    identifier, version = name.split("@")
    return getattr(metrics, f"{identifier.replace('-', '_')}_v{version}")


def client(yes: list[float] | None = None) -> Any:
    answers = [
        {"kind": "yesNo", "name": f"q{index + 1}", "probability": probability}
        for index, probability in enumerate(yes or [])
    ]
    return from_decision_function(
        "fake:decisions", lambda _request: DecisionReply("snapshot", cast(Any, answers))
    )


def score(options: dict[str, Any], yes: list[float], metric: str = FIXTURE["metric"]) -> ScoreValue:
    judge = metric_judge(metric_of(metric), decisions=client(yes), **options)
    result = judge.score(EvalCase("c", "input"), FIXTURE["evidence"][metric], trial_context())
    if inspect.isawaitable(result):
        return asyncio.run(cast(Coroutine[Any, Any, ScoreValue], result))
    return result


def test_only_the_metrics_of_the_fixture_have_a_default_threshold() -> None:
    defaults = {key: s["threshold"] for key, s in SETS.items() if "threshold" in s}
    assert defaults == FIXTURE["defaults"]


@pytest.mark.parametrize("row", FIXTURE["scores"], ids=lambda row: row["id"])
def test_verdict_at_the_threshold(row: dict[str, Any]) -> None:
    result = score(row["options"], row["yes"], row.get("metric", FIXTURE["metric"]))
    assert result.value == pytest.approx(row["value"])
    assert result.passed is row["pass"]
    assert result.data["threshold"] == row["threshold"]


def test_identity_includes_the_threshold() -> None:
    def settings_hashes(row: dict[str, Any]) -> list[str]:
        metric = row.get("metric", FIXTURE["metric"])
        return [
            cast(str, score(options, [1, 1], metric).data["judge"]["settingsHash"])
            for options in row["options"]
        ]

    for row in FIXTURE["sameIdentity"]:
        left, right = settings_hashes(row)
        assert left == right
    for row in FIXTURE["differentIdentity"]:
        left, right = settings_hashes(row)
        assert left != right


@pytest.mark.parametrize("row", FIXTURE["refused"], ids=lambda row: row["id"])
def test_refuses_a_bad_threshold_when_the_judge_is_made(row: dict[str, Any]) -> None:
    modes: dict[str, dict[str, Any]] = {
        "model": {
            "model": from_function(
                "fake:judge", lambda _request: ModelReply(text="{}", model="fake")
            )
        },
        "decisions": {"decisions": client()},
    }
    metric = metric_of(row.get("metric", FIXTURE["metric"]))
    with pytest.raises(TypeError) as caught:
        metric_judge(metric, **modes[row["mode"]], **row["options"])
    assert str(caught.value) == f"metric_judge: {row['error']}"
