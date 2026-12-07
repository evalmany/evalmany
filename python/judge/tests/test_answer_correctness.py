"""Fake-model coverage for answer correctness. No network."""

from __future__ import annotations

import asyncio
import json
from typing import Any, cast

import pytest

from trialkit.core import EvalCase, ScoreValue, TrialContext
from trialkit.judge import ModelReply, ModelRequest, from_function, metric_judge
from trialkit.judge._metric_decisions import SETS
from trialkit.judge.metrics import answer_correctness_v1

_EVIDENCE = {
    "request": "In what year did the Brexley ferry begin service?",
    "reference": "The Brexley ferry began service in 1962.",
    "answer": "The Brexley ferry began service in 1926.",
}


def _score(
    evidence: dict[str, str], *, passed: bool, rubric: str | None = None
) -> tuple[Any, ScoreValue, list[ModelRequest]]:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(
            text=json.dumps({"reason": "A reason.", "pass": passed}),
            model="fake",
        )

    judge: Any = metric_judge(
        answer_correctness_v1,
        model=from_function("fake:judge", reply),
        rubric=rubric,
    )
    score = cast(
        "ScoreValue",
        asyncio.run(
            judge.score(
                EvalCase("ferry", "input"),
                evidence,
                TrialContext("ferry", 1, lambda *_: None),
            )
        ),
    )
    return judge, score, requests


def test_sends_the_request_the_reference_and_the_answer_and_records_a_fail() -> None:
    judge, score, requests = _score(
        _EVIDENCE, passed=False, rubric="Compare the answer to the reference."
    )
    assert (judge.name, judge.version) == ("answer-correctness", "answer-correctness@1:reply2")
    assert (score.value, score.passed, score.reason) == (0, False, "A reason.")
    system, user = requests[0].messages[0].content, requests[0].messages[1].content
    assert "ground truth" in system
    assert "Compare the answer to the reference." in system
    tags = [line for line in user.splitlines() if line in ("<request>", "<reference>", "<answer>")]
    assert tags == ["<request>", "<reference>", "<answer>"]
    assert "began service in 1962." in user
    assert "began service in 1926." in user
    assert len(requests) == 1


def test_records_a_pass_for_a_verdict_of_true() -> None:
    _, score, _ = _score(_EVIDENCE, passed=True)
    assert (score.value, score.passed) == (1, True)


def test_refuses_a_blank_reference_before_any_model_call() -> None:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text=json.dumps({"reason": "r", "pass": True}), model="fake")

    judge: Any = metric_judge(answer_correctness_v1, model=from_function("fake:judge", reply))
    with pytest.raises(Exception, match="reference"):
        asyncio.run(
            judge.score(
                EvalCase("ferry", "input"),
                {**_EVIDENCE, "reference": "  "},
                TrialContext("ferry", 1, lambda *_: None),
            )
        )
    assert requests == []


def test_states_one_hedge_rule_in_the_text_prompt_and_the_first_decision_question() -> None:
    hedge = "A hedge around a fact that the answer commits to can pass;"
    assert hedge in answer_correctness_v1.template.system
    assert hedge in SETS["answer-correctness@1"]["questions"][0]["text"]
