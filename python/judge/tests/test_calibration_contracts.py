"""Calibration statistics and option boundaries, without models or elapsed-time bounds."""

from __future__ import annotations

import asyncio
import json
import math
import time
from dataclasses import dataclass
from pathlib import Path
from types import MappingProxyType, SimpleNamespace
from typing import Any

import pytest

from trialkit.core import (
    EvalCase,
    InfrastructureError,
    ScoreValue,
    Span,
    TrialContext,
    scorer,
    wilson,
)
from trialkit.core import _run as run_module
from trialkit.core import _trial as trial_module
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
    assert [(item.case_id, item.human, item.judge_label) for item in report.results] == [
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
    assert [(item.case_id, item.human, item.judge_label) for item in report.results] == [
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
        spans = ctx.spans
        assert list(spans) == expected
        seen.append([span["spanId"] for span in spans])
        spans[0]["status"] = "error"
        assert list(ctx.spans) == expected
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
    assert [(item.case_id, item.human, item.judge_label) for item in report.results] == [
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


def _scripted(
    labels: dict[str, list[bool]],
) -> tuple[Any, list[tuple[str, int]]]:
    """A judge that gives the labels of a case in call order, and the calls that it got."""
    calls: list[tuple[str, int]] = []

    @scorer(name="scripted", version="1")
    def judge(case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        calls.append((case.id, ctx.trial))
        given = labels.get(case.id, [])
        if ctx.trial > len(given):
            raise RuntimeError(f"no call {ctx.trial} for {case.id}")
        passed = given[ctx.trial - 1]
        return ScoreValue(int(passed), passed=passed, reason=f"call {ctx.trial}")

    return judge, calls


def _humans(count: int, *, label: bool | str = True) -> list[LabeledOutput]:
    return [
        LabeledOutput(EvalCase(f"c{index + 1}", "q"), "a", label=label) for index in range(count)
    ]


@pytest.mark.parametrize("options", [{}, {"repeats": 1}, {"repeats": 1.0}])
def test_no_repeats_is_no_stability_and_one_call_for_each_case(options: dict[str, Any]) -> None:
    judge, calls = _scripted({"c1": [True], "c2": [False]})
    report = asyncio.run(calibrate(judge, _humans(2), **options))
    assert report.stability is None
    assert len(calls) == 2


def test_agreement_and_the_matrix_come_from_the_first_call_only() -> None:
    judge, _calls = _scripted({"c1": [True, False, False], "c2": [False, True, True]})
    report = asyncio.run(calibrate(judge, _humans(2), repeats=3))
    assert report.n == 2
    assert report.agreement == 0.5
    assert [(r.case_id, r.human, r.judge_label) for r in report.results] == [
        ("c1", True, True),
        ("c2", True, False),
    ]
    assert [(d.case_id, d.reason) for d in report.disagreements] == [("c2", "call 1")]
    assert report.confusion == {"false": {"false": 0, "true": 0}, "true": {"false": 1, "true": 1}}
    stability = report.stability
    assert stability is not None
    assert (stability.repeats, stability.n, stability.stable, stability.rate) == (3, 2, 0, 0)
    assert [(u.case_id, u.human, u.judge_labels) for u in stability.unstable] == [
        ("c1", True, [True, False, False]),
        ("c2", True, [False, True, True]),
    ]


def test_every_call_is_made_and_the_interval_is_wilson_of_the_stable_cases() -> None:
    judge, calls = _scripted(
        {"c1": [False, False], "c2": [True, True], "c3": [True, False], "c4": [True, True]}
    )
    report = asyncio.run(calibrate(judge, _humans(4), repeats=2, concurrency=1))
    assert calls == [(f"c{i}", t) for i in range(1, 5) for t in (1, 2)]
    assert report.stability is not None
    assert report.stability.interval == wilson(3, 4)
    assert report.stability.rate == 0.75


def test_spans_are_replayed_and_usage_is_added_up_for_every_call() -> None:
    seen: list[list[str]] = []

    @scorer(name="costly", version="1")
    def judge(_case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        ctx.add_usage(input_tokens=100, output_tokens=10)
        seen.append([span["spanId"] for span in ctx.spans])
        return ScoreValue(1, passed=True)

    labeled = [LabeledOutput(EvalCase("a", "q"), "a", label=True, spans=[_span("s1"), _span("s2")])]
    report = asyncio.run(calibrate(judge, labeled, repeats=3))
    assert seen == [["s1", "s2"]] * 3
    assert (report.usage.input_tokens, report.usage.output_tokens) == (300, 30)


def test_a_later_call_that_skips_is_a_stability_error_with_its_reason_and_ends_the_calls() -> None:
    calls: list[int] = []

    @scorer(name="tired", version="1")
    def judge(_case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        calls.append(ctx.trial)
        if ctx.trial == 2:
            ctx.skip("out of quota")
        return ScoreValue(1, passed=True)

    report = asyncio.run(calibrate(judge, _humans(1), repeats=4))
    assert calls == [1, 2]
    assert report.n == 1
    assert report.errors == []
    assert report.stability is not None
    assert report.stability.n == 0
    assert [(e.case_id, e.message, e.call) for e in report.stability.errors] == [
        ("c1", "out of quota", 2)
    ]


def test_a_later_call_that_times_out_is_a_stability_error_and_ends_the_calls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[int] = []
    entered = asyncio.Event()
    release = asyncio.Event()
    trial_waits = 0

    class TrialAsyncio:
        def __getattr__(self, name: str) -> Any:
            return getattr(asyncio, name)

        async def wait(
            self,
            tasks: Any,
            *,
            timeout: float | None = None,
            return_when: Any = asyncio.ALL_COMPLETED,
        ) -> Any:
            nonlocal trial_waits
            if timeout is not None:
                trial_waits += 1
                if trial_waits == 1:
                    timeout = None
                else:
                    await entered.wait()
            return await asyncio.wait(tasks, timeout=timeout, return_when=return_when)

    # Freeze elapsed-time accounting for the passing call. The blocked second call uses a real
    # deadline after it enters; fake time cannot exercise asyncio's cancellation timer.
    fixed = time.perf_counter()
    clock = SimpleNamespace(perf_counter=lambda: fixed)
    monkeypatch.setattr(run_module, "time", clock)
    monkeypatch.setattr(trial_module, "time", clock)
    monkeypatch.setattr(trial_module, "asyncio", TrialAsyncio())

    @scorer(name="hanging", version="1")
    async def judge(_case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        calls.append(ctx.trial)
        if ctx.trial == 2:
            entered.set()
            await release.wait()
        return ScoreValue(1, passed=True)

    async def run() -> Any:
        try:
            return await calibrate(judge, _humans(1), repeats=3, trial_timeout_ms=20)
        finally:
            release.set()

    report = asyncio.run(run())
    assert calls == [1, 2]
    assert report.n == 1
    assert report.stability is not None
    assert [(e.case_id, e.call) for e in report.stability.errors] == [("c1", 2)]
    assert "timed out" in report.stability.errors[0].message


def test_a_later_call_that_raises_is_a_stability_error_not_a_flip() -> None:
    judge, calls = _scripted({"c1": [True]})
    report = asyncio.run(calibrate(judge, _humans(1), repeats=3))
    assert calls == [("c1", 1), ("c1", 2)]
    assert report.stability is not None
    assert report.stability.unstable == []
    assert [(e.case_id, e.message, e.call) for e in report.stability.errors] == [
        ("c1", "no call 2 for c1", 2)
    ]


def test_a_score_without_a_label_is_one_call_and_one_error() -> None:
    calls: list[int] = []

    @scorer(name="unlabeled", version="1")
    def judge(_case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        calls.append(ctx.trial)
        return ScoreValue(1, passed=True)

    report = asyncio.run(calibrate(judge, _humans(1, label="polite"), repeats=3))
    assert calls == [1]
    assert len(report.errors) == 1
    assert "data.label" in report.errors[0].message
    assert report.stability is not None
    assert (report.stability.n, report.stability.stable, report.stability.errors) == (0, 0, [])


def test_the_cap_is_accepted_and_a_whole_float_counts() -> None:
    judge, calls = _scripted({"c1": [True] * 20})
    report = asyncio.run(calibrate(judge, _humans(1), repeats=20.0))
    assert len(calls) == 20
    assert report.stability is not None
    assert report.stability.repeats == 20


class _Data(dict[str, Any]):
    """JSON data that is a `dict` subclass: core accepts it, and records it as it is."""


@dataclass(frozen=True, slots=True)
class _ClassScore(ScoreValue):
    """A `ScoreValue` subclass: core accepts it and records only the known fields."""


@pytest.mark.parametrize(
    "result",
    [
        _ClassScore(1, passed=True, data={"note": "no label"}),
        ScoreValue(1, passed=True, data=_Data(note="no label")),
        _ClassScore(1, passed=True, data=_Data(note="no label")),
    ],
    ids=["score subclass", "dict subclass data", "both"],
)
def test_the_calls_of_a_case_stop_when_a_score_of_any_accepted_shape_has_no_label(
    result: ScoreValue,
) -> None:
    calls: list[int] = []

    @scorer(name="shapes", version="1")
    def judge(_case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        calls.append(ctx.trial)
        return result

    report = asyncio.run(calibrate(judge, _humans(1, label="polite"), repeats=5))
    assert calls == [1]
    assert len(report.errors) == 1
    assert "data.label" in report.errors[0].message


def test_a_dict_subclass_with_a_label_is_a_verdict_for_every_call() -> None:
    calls: list[int] = []

    @scorer(name="labeled", version="1")
    def judge(_case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        calls.append(ctx.trial)
        return ScoreValue(1, passed=True, data=_Data(label="polite"))

    report = asyncio.run(calibrate(judge, _humans(1, label="polite"), repeats=3))
    assert calls == [1, 2, 3]
    assert report.errors == []
    assert report.stability is not None
    assert (report.stability.n, report.stability.stable) == (1, 1)


def test_a_mapping_that_is_not_a_dict_is_refused_by_core_after_one_call() -> None:
    calls: list[int] = []

    @scorer(name="mapping", version="1")
    def judge(_case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        calls.append(ctx.trial)
        return ScoreValue(1, passed=True, data=MappingProxyType({"label": "polite"}))

    report = asyncio.run(calibrate(judge, _humans(1, label="polite"), repeats=5))
    assert calls == [1]
    assert len(report.errors) == 1


ROOT = Path(__file__).resolve().parents[3]
CALIBRATION_LABELS = json.loads(
    (ROOT / "spec/fixtures/calibration-labels.json").read_text(encoding="utf-8")
)


def test_validates_every_human_label_before_scoring() -> None:
    calls = 0

    @scorer(name="labels", version="1")
    def judge(case: Any, output: Any, ctx: Any) -> ScoreValue:
        nonlocal calls
        calls += 1
        return ScoreValue(value=1, passed=True, data={"label": "1"})

    for label in CALIBRATION_LABELS["invalid"]:
        with pytest.raises(TypeError, match=r"calibrate:.*bad.*label.*boolean or string"):
            asyncio.run(
                calibrate(
                    judge,
                    [
                        LabeledOutput(EvalCase("valid", "q"), "a", label=True),
                        LabeledOutput(EvalCase("bad", "q"), "a", label),
                    ],
                )
            )
        assert calls == 0


def test_boolean_and_string_calibration_labels_stay_distinct() -> None:
    @scorer(name="labels", version="1")
    def judge(case: Any, output: Any, ctx: Any) -> ScoreValue:
        return ScoreValue(
            value=1, passed=output if isinstance(output, bool) else True, data={"label": output}
        )

    report = asyncio.run(
        calibrate(
            judge,
            [
                LabeledOutput(EvalCase(row["id"], "q"), row["label"], row["label"])
                for row in CALIBRATION_LABELS["mixed"]
            ],
        )
    )
    assert report.n == 4
    assert report.kappa == 1
    for row in CALIBRATION_LABELS["mixed"]:
        assert report.confusion[row["key"]][row["key"]] == 1
    assert report.agreement * report.n + len(report.disagreements) == report.n
