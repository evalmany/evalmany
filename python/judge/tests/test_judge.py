"""Offline judge and model-port contract tests."""

from __future__ import annotations

import asyncio
import hashlib
import importlib
from dataclasses import replace
from typing import Any

import pytest

from trialkit.core import EvalCase, TrialContext
from trialkit.core.errors import InfrastructureError


def api() -> Any:
    return importlib.import_module("trialkit.judge")


def ctx() -> TrialContext:
    return TrialContext("case-1", 1, lambda *_: None)


def test_rubric_judge_reads_reply_and_usage() -> None:
    j = api()
    requests = []

    async def reply(request: Any) -> Any:
        requests.append(request)
        return j.ModelReply(
            text='{"reason":"good","pass":true}',
            model="fake-1",
            usage={"input_tokens": 12, "output_tokens": 3},
        )

    judge = j.rubric_judge(model=j.from_function("fake:judge", reply), rubric="Be correct.")
    trial = ctx()
    result = asyncio.run(judge.score(EvalCase("case-1", "question"), "answer", trial))
    assert judge.name == "rubric"
    assert judge.version == "rubric@1"
    assert result.passed
    assert result.value == 1
    assert result.reason == "good"
    assert result.data["judge"]["model"] == "fake:judge"
    assert requests[0].temperature is None
    assert trial._usage.snapshot().input_tokens == 12


def test_classifier_judge_and_context() -> None:
    j = api()
    requests = []

    async def reply(request: Any) -> Any:
        requests.append(request)
        return j.ModelReply(text='{"reason":"r","label":"neutral"}', model="fake")

    judge = j.classifier_judge(
        model=j.from_function("fake:judge", reply),
        rubric="Rate tone.",
        choices={"polite": 1, "neutral": 0.5, "rude": 0},
        context=lambda _case, _output: "source",
    )
    result = asyncio.run(judge.score(EvalCase("case-1", "q"), "a", ctx()))
    assert judge.version == "classifier@2"
    assert result.passed
    assert result.value == 0.5
    assert result.data["label"] == "neutral"
    assert "<context>\nsource\n</context>" in requests[0].messages[1].content


@pytest.mark.parametrize(
    "text",
    [
        "",
        "not JSON",
        'Here is JSON: {"reason":"r","pass":true}',
        '{"reason":"r"}',
        '{"reason":"r","pass":"true"}',
        '{"reason":1,"pass":true}',
        '{"reason":"r","pass":true,"extra":1}',
        '{"reason":"r","pass":true,}',
        "[]",
        "null",
        '```js\n{"reason":"r","pass":true}\n```',
        '```json\n{"reason":"r","pass":true}\n```\nextra',
    ],
)
def test_unreadable_replies_are_infrastructure_errors(text: str) -> None:
    j = api()
    model = j.from_function("fake:judge", lambda _request: j.ModelReply(text=text, model="fake"))
    judge = j.rubric_judge(model=model, rubric="Be correct.")
    with pytest.raises(InfrastructureError, match="judge reply unreadable"):
        asyncio.run(judge.score(EvalCase("case-1", "q"), "a", ctx()))


@pytest.mark.parametrize("label", ["unknown", "Good", "constructor", ""])
def test_classifier_rejects_unlisted_labels(label: str) -> None:
    j = api()
    model = j.from_function(
        "fake:judge",
        lambda _request: j.ModelReply(json={"reason": "r", "label": label}, text="", model="fake"),
    )
    judge = j.classifier_judge(model=model, rubric="r", choices={"good": 1})
    with pytest.raises(InfrastructureError, match="label"):
        asyncio.run(judge.score(EvalCase("case-1", "q"), "a", ctx()))


@pytest.mark.parametrize("cause", [ValueError("model failed"), BaseException("model failed")])
def test_every_model_call_exception_is_wrapped(cause: BaseException) -> None:
    j = api()

    def fail(_request: Any) -> Any:
        raise cause

    judge = j.rubric_judge(model=j.from_function("fake:judge", fail), rubric="Be correct.")
    with pytest.raises(InfrastructureError, match="judge model call failed") as caught:
        asyncio.run(judge.score(EvalCase("case-1", "q"), "a", ctx()))
    assert caught.value.__cause__ is cause


def test_openai_model_keeps_secret_out_of_repr() -> None:
    j = api()
    model = j.openai_model(
        base_url="https://api.openai.com/v1", api_key="fake-secret", model="test"
    )
    assert model.id == "openai:test"
    assert "fake-secret" not in repr(model)


def test_calibration_report() -> None:
    j = api()
    model = j.from_function(
        "fake:judge", lambda _request: j.ModelReply(text='{"reason":"r","pass":true}', model="fake")
    )
    judge = j.rubric_judge(model=model, rubric="Be correct.")
    items = [
        j.LabeledOutput(eval_case=EvalCase("a", "q"), output="a", label=True),
        j.LabeledOutput(eval_case=EvalCase("b", "q"), output="b", label=False),
    ]
    report = asyncio.run(j.calibrate(judge, items))
    assert report.n == 2
    assert report.agreement == 0.5
    assert report.kappa == 0
    assert report.confusion["false"]["true"] == 1
    assert report.disagreements[0].case_id == "b"


def test_prompt_hash_follows_the_system_prompt_of_each_case() -> None:
    j = api()
    systems: list[str] = []

    async def reply(request: Any) -> Any:
        systems.append(request.messages[0].content)
        return j.ModelReply(text='{"reason":"r","pass":true}', model="fake")

    template = replace(j.rubric_v1, system=j.rubric_v1.system + "\nThe output: {{output}}")
    judge = j.rubric_judge(
        model=j.from_function("fake:judge", reply), rubric="Be correct.", template=template
    )
    results = [
        asyncio.run(judge.score(EvalCase("case-1", "q"), output, ctx()))
        for output in ("A", "B", "A")
    ]
    hashes = [result.data["judge"]["promptHash"] for result in results]
    expected = [
        "sha256:" + hashlib.sha256(system.encode("utf-8")).hexdigest() for system in systems
    ]
    assert systems[0] != systems[1]
    assert systems[0] == systems[2]
    assert hashes == expected
