"""Judge errors, usage, cancellation and calibration through core."""

from __future__ import annotations

import asyncio
import json
import math
from pathlib import Path
from typing import Any, cast

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ScoreValue,
    TokenUsage,
    TrialContext,
    run_eval,
    scorer,
)
from evalmany.judge import (
    LabeledOutput,
    ModelReply,
    ModelRequest,
    calibrate,
    classifier_judge,
    from_function,
    rubric_context_v1,
    rubric_judge,
    rubric_v1,
)
from python.judge.tests.support import CUSTOM_USAGE, score_judge, token_usage

REJECTED_ENVELOPES = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/text-envelope-usage.json").read_text(
        encoding="utf-8"
    )
)


@pytest.mark.parametrize("row", REJECTED_ENVELOPES, ids=lambda row: row["id"])
def test_accounts_for_a_rejected_reply(row: dict[str, Any]) -> None:
    wire = row["reply"]
    reply = (
        None
        if wire is None
        else ModelReply(wire["text"], wire["model"], usage=token_usage(wire["usage"]))
    )
    model = from_function("fake:judge", lambda _: cast("ModelReply", reply))
    judge = rubric_judge(model=model, rubric="Correct.")
    definition = EvalDefinition(
        name="unusable reply",
        dataset=Dataset(cases=[EvalCase("c", "q")]),
        task=lambda _: "a",
        scorers=[judge],
    )
    result = asyncio.run(run_eval(definition))
    trial = result.cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", "infrastructure", ())
    assert trial.error is not None
    assert row.get("pythonError", row["error"]) in trial.error.message
    assert (None if trial.usage is None else trial.usage.input_tokens) == row.get("inputTokens")
    assert result.summary.usage.input_tokens == row.get("inputTokens", 0)


class _UnreadableUsage(TokenUsage):
    def __getattribute__(self, name: str) -> Any:
        if name == "output_tokens":
            raise RuntimeError("usage is not readable")
        return super().__getattribute__(name)


@pytest.mark.parametrize(
    "row",
    [
        *CUSTOM_USAGE,
        {"id": "unreadable-count", "raw": _UnreadableUsage(input_tokens=7), "outcome": "error"},
    ],
    ids=lambda row: row["id"],
)
def test_checks_custom_reply_usage(row: dict[str, Any]) -> None:
    usage = token_usage(row["counts"]) if "counts" in row else row.get("raw")
    model = from_function(
        "fake:judge",
        lambda _: ModelReply(text='{"pass":true,"reason":"yes"}', model="fake", usage=usage),
    )
    judge = rubric_judge(model=model, rubric="Be correct")
    definition = EvalDefinition(
        name="custom usage",
        dataset=Dataset(cases=[EvalCase("c", "q")]),
        task=lambda _: "a",
        scorers=[judge],
    )
    result = asyncio.run(run_eval(definition))
    case = result.cases[0]
    trial = case.trials[0]
    recorded = token_usage(row["recorded"]) if "recorded" in row else None
    assert case.outcome == row["outcome"]
    assert (trial.usage_by.scorers if trial.usage_by is not None else None) == recorded
    assert result.summary.usage == (recorded or TokenUsage(input_tokens=0, output_tokens=0))
    if case.outcome == "error":
        assert trial.error_class == "infrastructure"
        assert trial.error is not None
        assert trial.error.name == "InfrastructureError"
        assert trial.scores == ()


class _UsageInspectionError(BaseException):
    pass


@pytest.mark.parametrize(
    "kind",
    [_UsageInspectionError, asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit],
)
def test_unreadable_usage_follows_model_exception_rules(kind: type[BaseException]) -> None:
    failure = kind("usage is not readable")

    class UnreadableUsage(TokenUsage):
        def __getattribute__(self, name: str) -> Any:
            if name == "output_tokens":
                raise failure
            return super().__getattribute__(name)

    model = from_function(
        "fake:judge",
        lambda _: ModelReply(
            text='{"pass":true,"reason":"yes"}', model="fake", usage=UnreadableUsage(input_tokens=7)
        ),
    )
    judge = rubric_judge(model=model, rubric="Be correct")
    expected = InfrastructureError if kind is _UsageInspectionError else kind
    with pytest.raises(expected) as caught:
        score_judge(judge)
    if kind is _UsageInspectionError:
        assert caught.value.__cause__ is failure
    else:
        assert caught.value is failure


@pytest.mark.parametrize("field", ["invalid text", "usage", "json"])
def test_text_reply_field_errors_preserve_usage_order_and_cause(field: str) -> None:
    reads: list[str] = []
    failure = RuntimeError(f"{field} is unreadable")

    class Reply(ModelReply):
        def __getattribute__(self, name: str) -> Any:
            if name in ("text", "model", "json", "usage"):
                reads.append(name)
            if name == field:
                raise failure
            return super().__getattribute__(name)

    reported = TokenUsage(input_tokens=7, output_tokens=2)
    text = cast("str", 5) if field == "invalid text" else ""
    reply = Reply(text=text, model="fake", usage=reported)
    judge = rubric_judge(model=from_function("fake:judge", lambda _: reply), rubric="Correct.")
    definition = EvalDefinition(
        name="unreadable field",
        dataset=Dataset(cases=[EvalCase("c", "q")]),
        task=lambda _: "a",
        scorers=[judge],
    )
    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]
    assert trial.error_class == "infrastructure"
    assert trial.error is not None
    assert trial.error.message.startswith("judge reply unreadable:")
    assert trial.scores == ()
    if field == "invalid text":
        assert reads == ["text", "usage"]
        assert trial.usage == reported
    else:
        assert trial.error.cause is not None
        assert trial.error.cause.message == str(failure)
        assert trial.usage == (reported if field == "json" else None)
        assert reads == (
            ["text", "model", "usage", "json"] if field == "json" else ["text", "model", "usage"]
        )


@pytest.mark.parametrize("field", ["text", "model"])
def test_does_not_format_invalid_envelope_objects(field: str) -> None:
    reads: list[str] = []

    class Reply(ModelReply):
        def __getattribute__(self, name: str) -> Any:
            if name in ("usage", "json"):
                reads.append(name)
            return super().__getattribute__(name)

    reply = Reply(text="", model="fake", usage=TokenUsage(input_tokens=7))
    object.__setattr__(reply, field, reply)
    judge = rubric_judge(model=from_function("fake:judge", lambda _: reply), rubric="Correct.")
    with pytest.raises(InfrastructureError, match=rf"{field} must be"):
        score_judge(judge)
    assert reads == ["usage"]


@pytest.mark.parametrize("field", ["reply", "text", "model", "empty model"])
def test_malformed_envelope_is_infrastructure_without_running_type_hooks(field: str) -> None:
    reads: list[str] = []

    class NotAReplyOrString:
        def __getattribute__(self, name: str) -> Any:
            if name == "__class__":
                reads.append(name)
                raise RuntimeError("inspected an invalid field")
            return super().__getattribute__(name)

    class String(str):
        def __bool__(self) -> bool:
            reads.append("__bool__")
            return True

    reply: object = NotAReplyOrString()
    if field != "reply":
        reply = ModelReply(
            text=cast("str", NotAReplyOrString()) if field == "text" else "",
            model=String("") if field == "empty model" else cast("str", NotAReplyOrString()),
            json={"pass": True, "reason": "should not be read"},
            usage=TokenUsage(input_tokens=7),
        )

    class Client:
        id = "fake:judge"

        async def generate(self, request: ModelRequest) -> ModelReply:
            return cast("ModelReply", reply)

    judge = rubric_judge(model=Client(), rubric="Correct.")
    definition = EvalDefinition(
        name="malformed envelope",
        dataset=Dataset(cases=[EvalCase("c", "q")]),
        task=lambda _: "a",
        scorers=[judge],
    )
    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]
    assert (trial.outcome, trial.error_class) == ("error", "infrastructure")
    assert trial.error is not None
    expected = "expected a ModelReply" if field == "reply" else f"{field.split()[-1]} must be"
    assert f"judge reply unreadable: {expected}" in trial.error.message
    usage = None if field == "reply" else TokenUsage(input_tokens=7, output_tokens=0)
    assert trial.usage == usage
    assert not trial.scores
    assert reads == []


def test_uses_envelope_strings_without_calling_subclass_methods() -> None:
    class String(str):
        def __bool__(self) -> bool:
            raise AssertionError("must not call the string subclass")

        def __str__(self) -> str:
            raise AssertionError("must not call the string subclass")

        def strip(self, chars: str | None = None, /) -> str:
            raise AssertionError("must not call the string subclass")

    reply = ModelReply(text=String('{"reason":"yes","pass":true}'), model=String("fake"))
    judge = rubric_judge(model=from_function("fake:judge", lambda _: reply), rubric="Correct.")
    score = score_judge(judge)
    assert score.passed
    assert score.data is not None
    assert score.data["judge"]["replyModel"] == "fake"


def test_bad_reply_usage_is_attributed_to_scorers() -> None:
    model = from_function(
        "fake:judge",
        lambda _: ModelReply(
            text="bad", model="fake", usage=TokenUsage(input_tokens=7, output_tokens=2, cost=0.01)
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


def test_classifier_pass_rule_is_checked_at_creation() -> None:
    model = from_function(
        "fake:judge", lambda _: ModelReply(text='{"reason":"r","label":"good"}', model="fake")
    )

    def invalid(_label: str) -> Any:
        return "not a boolean"

    with pytest.raises(TypeError, match="pass_label must return a boolean"):
        classifier_judge(model=model, rubric="r", choices={"good": 1}, pass_label=invalid)


def test_structured_output_without_text_and_one_fence_are_accepted() -> None:
    cases = [
        ModelReply(text="", json={"reason": "yes", "pass": True}, model="fake"),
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
        rubric_judge(model=model, rubric="r", template=rubric_context_v1)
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
