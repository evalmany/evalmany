"""Judge errors, usage, cancellation and calibration through core."""

from __future__ import annotations

import asyncio
import math
from typing import Any

import pytest

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    run_eval,
    scorer,
)
from trialkit.judge import (
    LabeledOutput,
    ModelReply,
    ModelRequest,
    calibrate,
    classifier_judge,
    from_function,
    rubric_judge,
    rubric_v1,
    rubric_v2,
)


def test_bad_reply_usage_is_attributed_to_scorers() -> None:
    model = from_function(
        "fake:judge",
        lambda _: ModelReply(
            text="bad", model="fake", usage={"input_tokens": 7, "output_tokens": 2, "cost": 0.01}
        ),
    )
    judge = rubric_judge(model=model, rubric="Be correct")
    definition = EvalDefinition(
        name="e", dataset=Dataset(cases=[EvalCase("c", "q")]), task=lambda _: "a", scorers=[judge]
    )
    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]
    assert trial.outcome == "error"
    assert trial.usage is not None
    assert trial.usage.input_tokens == 7
    assert trial.usage_by is not None
    assert trial.usage_by.scorers is not None
    assert trial.usage_by.scorers.cost == 0.01


def test_classifier_result_uses_the_core_validator() -> None:
    model = from_function(
        "fake:judge", lambda _: ModelReply(text='{"reason":"r","label":"good"}', model="fake")
    )

    def invalid(_label: str) -> Any:
        return "not a boolean"

    judge = classifier_judge(model=model, rubric="r", choices={"good": 1}, pass_label=invalid)
    definition = EvalDefinition(
        name="e", dataset=Dataset(cases=[EvalCase("c", "q")]), task=lambda _: "a", scorers=[judge]
    )
    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]
    assert trial.outcome == "error"
    assert trial.error is not None
    assert "passed" in trial.error.message


def test_structured_output_precedes_text_and_one_fence_is_accepted() -> None:
    cases = [
        ModelReply(text="not json", json={"reason": "yes", "pass": True}, model="fake"),
        ModelReply(text='```json\n{"reason":"yes","pass":true}\n```', model="fake"),
    ]
    for reply in cases:

        def respond(_request: ModelRequest, response: ModelReply = reply) -> ModelReply:
            return response

        judge: Any = rubric_judge(model=from_function("fake:judge", respond), rubric="r")
        result = asyncio.run(
            judge.score(EvalCase("c", "q"), "a", TrialContext("c", 1, lambda *_: None))
        )
        assert result.passed
        assert result.reason == "yes"


def test_templates_require_context_compatibility() -> None:
    model = from_function("fake:judge", lambda _: ModelReply(text="", model="fake"))
    with pytest.raises(TypeError, match="context"):
        rubric_judge(
            model=model, rubric="r", template=rubric_v1, context=lambda _case, _output: "context"
        )
    with pytest.raises(TypeError, match="context"):
        rubric_judge(model=model, rubric="r", template=rubric_v2)
    with pytest.raises((TypeError, ValueError), match="choices"):
        classifier_judge(model=model, rubric="r", choices={})


def test_cancellation_reaches_model_and_prevents_a_reply() -> None:
    async def run() -> None:
        started = asyncio.Event()
        stopped = asyncio.Event()

        async def generate(_request: ModelRequest) -> ModelReply:
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()
            return ModelReply(text="", model="fake")

        judge: Any = rubric_judge(model=from_function("fake:judge", generate), rubric="r")
        task = asyncio.create_task(
            judge.score(EvalCase("c", "q"), "a", TrialContext("c", 1, lambda *_: None))
        )
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert stopped.is_set()

    asyncio.run(run())


def test_calibrate_omits_thrown_verdicts_and_handles_single_label() -> None:
    @scorer(name="fixed", version="1")
    def judge(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        if case.id == "bad":
            raise TypeError("picker broke")
        return ScoreValue(1, passed=True, reason="yes")

    cases = [
        LabeledOutput(EvalCase("ok", "q"), "a", label=True),
        LabeledOutput(EvalCase("bad", "q"), "a", label=False),
    ]
    report = asyncio.run(calibrate(judge, cases))
    assert report.n == 1
    assert report.agreement == 1
    assert math.isnan(report.kappa)
    assert report.errors[0].case_id == "bad"
    assert report.errors[0].message == "picker broke"


def test_calibration_compares_class_labels_and_reports_missing_label() -> None:
    @scorer(name="fixed", version="1")
    def judge(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        label = True if case.id == "bad" else "good"
        return ScoreValue(1, passed=True, data={"label": label})

    cases = [
        LabeledOutput(EvalCase("one", "q"), "a", label="good"),
        LabeledOutput(EvalCase("two", "q"), "a", label="bad"),
        LabeledOutput(EvalCase("bad", "q"), "a", label="good"),
    ]
    report = asyncio.run(calibrate(judge, cases))
    assert report.n == 2
    assert report.agreement == 0.5
    assert report.confusion == {"bad": {"bad": 0, "good": 1}, "good": {"bad": 0, "good": 1}}
    assert [item.case_id for item in report.disagreements] == ["two"]
    assert [item.case_id for item in report.errors] == ["bad"]


def test_trial_timeout_cancels_a_hung_judge() -> None:
    # This exercises the real trial timer, without an elapsed-time assertion.
    async def run() -> None:
        stopped = asyncio.Event()
        started = asyncio.Event()

        async def generate(_request: ModelRequest) -> ModelReply:
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()
            return ModelReply(text="", model="fake")

        async def task(_input: str) -> str:
            return "a"

        judge = rubric_judge(model=from_function("fake:judge", generate), rubric="r")
        definition = EvalDefinition(
            name="e", dataset=Dataset(cases=[EvalCase("c", "q")]), task=task, scorers=[judge]
        )
        result = await run_eval(definition, trial_timeout_ms=200)
        assert result.cases[0].trials[0].outcome == "error"
        assert started.is_set()
        await stopped.wait()

    asyncio.run(run())
