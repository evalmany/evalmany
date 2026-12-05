"""Fake-model coverage for entity coverage and transcript fidelity. No network."""

from __future__ import annotations

import asyncio
import json
from typing import Any, cast

from trialkit.core import EvalCase, ScoreValue, TrialContext
from trialkit.judge import ModelReply, ModelRequest, from_function, metric_judge
from trialkit.judge.metrics import entity_coverage_v1, transcript_fidelity_v1


def test_entity_coverage_sends_the_reference_and_records_a_fail() -> None:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(
            text=json.dumps({"reason": "The Sol kettle is missing.", "pass": False}),
            model="fake",
        )

    judge: Any = metric_judge(entity_coverage_v1, model=from_function("fake:judge", reply))
    score = cast(
        "ScoreValue",
        asyncio.run(
            judge.score(
                EvalCase("kiosk", "input"),
                {
                    "request": "What does the Nara kiosk sell?",
                    "reference": "The Nara kiosk sells the Sol kettle.",
                    "sources": ["The Nara kiosk sells tea."],
                },
                TrialContext("kiosk", 1, lambda *_: None),
            )
        ),
    )
    assert (judge.name, judge.version) == ("entity-coverage", "entity-coverage@1:reply2")
    assert (score.value, score.passed, score.reason) == (0, False, "The Sol kettle is missing.")
    system, user = requests[0].messages[0].content, requests[0].messages[1].content
    assert "named entity" in system
    assert "Sol kettle" in user
    assert "The Nara kiosk sells tea." in user
    assert len(requests) == 1


def test_transcript_fidelity_sends_both_texts_and_records_a_pass() -> None:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(
            text=json.dumps({"reason": "Only the contraction differs.", "pass": True}),
            model="fake",
        )

    judge: Any = metric_judge(
        transcript_fidelity_v1,
        model=from_function("fake:judge", reply),
        rubric="Treat a contraction as the same words.",
    )
    score = cast(
        "ScoreValue",
        asyncio.run(
            judge.score(
                EvalCase("gate", "input"),
                {"reference": "Do not open the gate.", "answer": "Don't open the gate."},
                TrialContext("gate", 1, lambda *_: None),
            )
        ),
    )
    assert (judge.name, judge.version) == ("transcript-fidelity", "transcript-fidelity@1:reply2")
    assert (score.value, score.passed, score.reason) == (1, True, "Only the contraction differs.")
    system, user = requests[0].messages[0].content, requests[0].messages[1].content
    assert "heard transcript" in system
    assert "Treat a contraction as the same words." in system
    assert "Do not open the gate." in user
    assert "Don't open the gate." in user
    assert "<request>" not in user
    assert len(requests) == 1
