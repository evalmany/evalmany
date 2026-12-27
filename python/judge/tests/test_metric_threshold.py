"""The threshold option of a decision verdict metric, from the shared fixture."""

from __future__ import annotations

import asyncio
import inspect
import json
from collections.abc import Coroutine
from pathlib import Path
from typing import Any, cast

import pytest

import evalmany.judge.metrics as metrics
from evalmany.core import DecisionReply, EvalCase, ScoreValue, from_decision_function
from evalmany.core.testing import trial_context
from evalmany.judge import ModelReply, from_function, metric_judge
from evalmany.judge._metric_decisions import SETS

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads(
    (ROOT / "spec/fixtures/decisions/metric-threshold.json").read_text(encoding="utf-8")
)
EVIDENCE = {"request": "Which plan?", "sources": ["Pro includes support."], "answer": "Pro."}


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


def score(options: dict[str, Any], yes: list[float]) -> ScoreValue:
    judge = metric_judge(metric_of(FIXTURE["metric"]), decisions=client(yes), **options)
    result = judge.score(EvalCase("c", "input"), EVIDENCE, trial_context())
    if inspect.isawaitable(result):
        return asyncio.run(cast(Coroutine[Any, Any, ScoreValue], result))
    return result


def test_a_question_set_has_no_threshold() -> None:
    assert all("threshold" not in question_set for question_set in SETS.values())


@pytest.mark.parametrize("row", FIXTURE["scores"], ids=lambda row: row["id"])
def test_verdict_at_the_threshold(row: dict[str, Any]) -> None:
    result = score(row["options"], row["yes"])
    assert result.value == pytest.approx(row["value"])
    assert result.passed is row["pass"]
    assert result.data["threshold"] == row["threshold"]


def test_identity_includes_the_threshold() -> None:
    def settings_hash(options: dict[str, Any]) -> str:
        return cast(str, score(options, [1, 1]).data["judge"]["settingsHash"])

    for left, right in FIXTURE["sameIdentity"]:
        assert settings_hash(left) == settings_hash(right)
    for left, right in FIXTURE["differentIdentity"]:
        assert settings_hash(left) != settings_hash(right)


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


@pytest.mark.parametrize("threshold", [float("nan"), float("inf"), float("-inf")])
def test_refuses_non_finite_thresholds(threshold: float) -> None:
    with pytest.raises(TypeError, match="threshold must be a finite number from 0 to 1"):
        metric_judge(metric_of(FIXTURE["metric"]), decisions=client(), threshold=threshold)
