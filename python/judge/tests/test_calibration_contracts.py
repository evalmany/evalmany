"""Calibration statistics and option boundaries, without models or elapsed-time bounds."""

from __future__ import annotations

import asyncio
import json
import math
from typing import Any

import pytest

from trialkit.core import EvalCase, InfrastructureError, ScoreValue, Span, TrialContext, scorer
from trialkit.judge import LabeledOutput, ModelReply, calibrate, classifier_judge, from_function


@pytest.mark.parametrize(
    ("table", "agreement", "kappa"),
    [
        ([("a", "a"), ("b", "b"), ("c", "c")], 1, 1),
        ([("a", "b"), ("b", "c"), ("c", "a")], 0, -0.5),
        ([(True, False), (False, True)], 0, -1),
        ([(True, True), (True, False), (False, False), (False, True)], 0.5, 0),
    ],
)
def test_multilabel_and_negative_kappa(
    table: list[tuple[bool | str, bool | str]], agreement: float, kappa: float
) -> None:
    answers = {str(index): predicted for index, (_human, predicted) in enumerate(table)}

    @scorer(name="fixed", version="1")
    def judge(case: EvalCase[Any, Any], _output: Any, _ctx: TrialContext) -> ScoreValue:
        label = answers[case.id]
        return (
            ScoreValue(1, passed=True, data={"label": label})
            if isinstance(label, str)
            else ScoreValue(int(label), passed=label)
        )

    labeled = [
        LabeledOutput(EvalCase(str(index), "q"), "a", human)
        for index, (human, _predicted) in enumerate(table)
    ]
    report = asyncio.run(calibrate(judge, labeled))
    assert report.n == len(table)
    assert report.agreement == agreement
    assert report.kappa == pytest.approx(kappa)
    assert sum(sum(row.values()) for row in report.confusion.values()) == report.n
    assert [(item.case_id, item.human, item.judge) for item in report.results] == [
        (str(index), human, predicted) for index, (human, predicted) in enumerate(table)
    ]
    assert [item.case_id for item in report.disagreements] == [
        str(index) for index, (human, predicted) in enumerate(table) if human != predicted
    ]
    assert not report.errors


def test_all_errors_gives_no_agreement() -> None:
    @scorer(name="down", version="1")
    def judge(_case: EvalCase[Any, Any], _output: Any, _ctx: TrialContext) -> ScoreValue:
        raise InfrastructureError("offline")

    report = asyncio.run(calibrate(judge, [LabeledOutput(EvalCase("c", "q"), "a", label=True)]))
    assert report.n == 0
    assert math.isnan(report.agreement)
    assert math.isnan(report.kappa)
    assert report.confusion == {}
    assert report.disagreements == []
    assert report.errors[0].case_id == "c"
    assert "offline" in report.errors[0].message


def test_results_list_each_scored_case_in_order_and_no_error() -> None:
    @scorer(name="fixed", version="1")
    def judge(case: EvalCase[Any, Any], _output: Any, _ctx: TrialContext) -> ScoreValue:
        if case.id == "err":
            raise InfrastructureError("offline")
        return ScoreValue(1, passed=True, reason=f"reason {case.id}")

    labeled = [
        LabeledOutput(EvalCase(case_id, "q"), "a", label=human)
        for case_id, human in (("a", True), ("err", True), ("b", False))
    ]
    report = asyncio.run(calibrate(judge, labeled, concurrency=1))
    assert [(item.case_id, item.human, item.judge) for item in report.results] == [
        ("a", True, True),
        ("b", False, True),
    ]
    assert [item.case_id for item in report.errors] == ["err"]
    assert [(item.case_id, item.reason) for item in report.disagreements] == [("b", "reason b")]
    assert report.n == len(report.results)


def _span(span_id: str) -> Span:
    return {"name": span_id, "spanId": span_id, "status": "ok", "attributes": {}}


def test_spans_are_replayed_once_per_case_in_record_order_through_core_validation() -> None:
    labeled = [
        LabeledOutput(EvalCase("a", "q"), "a", label=True, spans=[_span("s1"), _span("s2")]),
        LabeledOutput(EvalCase("b", "q"), "b", label=True, spans=[_span("s3")]),
    ]
    before = json.dumps([item.spans for item in labeled])
    seen: list[list[str]] = []

    @scorer(name="span-evidence", version="1")
    def judge(case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        expected = next(item.spans for item in labeled if item.eval_case.id == case.id)
        assert list(ctx.spans) == expected
        seen.append([span["spanId"] for span in ctx.spans])
        with pytest.raises(TypeError):
            ctx.spans[0]["status"] = "error"
        return ScoreValue(1, passed=True)

    for _ in range(2):
        report = asyncio.run(calibrate(judge, labeled, concurrency=1))
        assert report.errors == []
        assert report.n == 2
    assert seen == [["s1", "s2"], ["s3"], ["s1", "s2"], ["s3"]]
    assert json.dumps([item.spans for item in labeled]) == before


def test_a_case_with_invalid_spans_is_an_error_and_not_a_result() -> None:
    @scorer(name="fixed", version="1")
    def judge(_case: EvalCase[Any, Any], _output: Any, _ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1, passed=True)

    labeled = [
        LabeledOutput(EvalCase("a", "q"), "a", label=True, spans=[_span("s1"), _span("s1")]),
        LabeledOutput(EvalCase("b", "q"), "b", label=True),
    ]
    report = asyncio.run(calibrate(judge, labeled, concurrency=1))
    assert report.n == 1
    assert [item.case_id for item in report.errors] == ["a"]
    assert "spanId must be unique" in report.errors[0].message
    assert [(item.case_id, item.human, item.judge) for item in report.results] == [
        ("b", True, True)
    ]


@pytest.mark.parametrize("items", [[], [LabeledOutput(EvalCase("c", "q"), "a", label=True)] * 2])
def test_empty_and_duplicate_calibration_cases(items: list[LabeledOutput]) -> None:
    calls: list[str] = []

    @scorer(name="fixed", version="1")
    def judge(case: EvalCase[Any, Any], _output: Any, _ctx: TrialContext) -> ScoreValue:
        calls.append(case.id)
        return ScoreValue(1, passed=True)

    with pytest.raises((TypeError, ValueError)):
        asyncio.run(calibrate(judge, items))
    assert not calls


@pytest.mark.parametrize(
    "options",
    [
        {"concurrency": 0},
        {"concurrency": 1.5},
        {"concurrency": math.nan},
        {"trial_timeout_ms": 0},
        {"trial_timeout_ms": math.inf},
    ],
)
def test_calibration_option_validation_precedes_scores(options: dict[str, Any]) -> None:
    calls: list[str] = []

    @scorer(name="fixed", version="1")
    def judge(case: EvalCase[Any, Any], _output: Any, _ctx: TrialContext) -> ScoreValue:
        calls.append(case.id)
        return ScoreValue(1, passed=True)

    with pytest.raises((TypeError, ValueError)):
        asyncio.run(
            calibrate(judge, [LabeledOutput(EvalCase("c", "q"), "a", label=True)], **options)
        )
    assert not calls


def test_concurrency_is_bounded_without_wall_clock_assertions() -> None:
    async def run() -> None:
        reached = asyncio.Event()
        release = asyncio.Event()
        active = 0
        peak = 0
        calls: list[str] = []

        @scorer(name="fixed", version="1")
        async def judge(case: EvalCase[Any, Any], _output: Any, _ctx: TrialContext) -> ScoreValue:
            nonlocal active, peak
            calls.append(case.id)
            active += 1
            peak = max(peak, active)
            if active == 2:
                reached.set()
            await release.wait()
            active -= 1
            return ScoreValue(1, passed=True)

        labeled = [LabeledOutput(EvalCase(str(index), "q"), "a", label=True) for index in range(4)]
        pending = asyncio.create_task(calibrate(judge, labeled, concurrency=2))
        await reached.wait()
        assert len(calls) == 2
        release.set()
        report = await pending
        assert peak == 2
        assert report.n == 4

    asyncio.run(run())


@pytest.mark.parametrize("value", [None, "yes", 1])
def test_invalid_pass_rule_is_rejected_at_creation(value: Any) -> None:
    model = from_function("fake", lambda _: ModelReply(text="", model="fake"))
    with pytest.raises(TypeError, match="must return a boolean"):
        classifier_judge(model=model, rubric="r", choices={"good": 1}, pass_label=lambda _: value)


def test_throwing_pass_rule_fails_before_model_call() -> None:
    calls: list[Any] = []

    def reply(request: Any) -> ModelReply:
        calls.append(request)
        return ModelReply(text="", model="fake")

    model = from_function("fake", reply)

    def broken(_label: str) -> bool:
        raise ValueError("pass rule broke")

    with pytest.raises(ValueError, match="pass rule broke"):
        classifier_judge(model=model, rubric="r", choices={"good": 1}, pass_label=broken)
    assert not calls
