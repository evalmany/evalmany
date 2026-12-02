"""Completed evidence stays immutable across checks and reporter queues."""

from __future__ import annotations

import asyncio
import contextlib
import heapq
import json
from collections.abc import Sequence
from typing import Any, cast

import pytest

from python.core.tests.support import SPEC, MemoryReporter, asynctest
from trialkit.core import (
    CaseResult,
    Dataset,
    ErrorInfo,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    scorer,
)
from trialkit.core.adapter import (
    CaseMarks,
    EvalTestContext,
    create_eval_suite,
    eval_settings,
    start_run,
)

FIXTURE = json.loads((SPEC / "fixtures/immutable-evidence.json").read_text("utf-8"))


def pop_heap(items: list[int]) -> None:
    with contextlib.suppress(TypeError):
        heapq.heappop(items)


def overwrite(row: CaseResult) -> None:
    trial = row.trials[0]
    data = trial.scores[0].data
    attachment = next(item for item in trial.attachments if item.name == "evidence")
    value = attachment.value
    for target, key in (
        (data, "violations"),
        (data["items"][0], "violations"),
        (value, "violations"),
        (value["items"][0], "violations"),
        (trial.metrics, "violations"),
    ):
        with contextlib.suppress(TypeError):
            cast(Any, target)[key] = FIXTURE["attemptedValue"]
    with contextlib.suppress(TypeError):
        data["items"].append({"violations": FIXTURE["attemptedValue"]})
    with contextlib.suppress(TypeError):
        dict.__setitem__(data, "violations", FIXTURE["attemptedValue"])


@asynctest
async def test_stored_evidence_is_isolated_from_callers_and_checks() -> None:
    events: list[Any] = []
    queued: list[Any] = []
    gate = asyncio.Event()

    class Immediate:
        def on_event(self, event: Any) -> None:
            events.append(event)

    class Queued:
        async def on_event(self, event: Any) -> None:
            await gate.wait()
            queued.append(event)

    def task(value: str, ctx: TrialContext) -> str:
        ctx.attach("evidence", FIXTURE["attachment"])
        ctx.metric("violations", FIXTURE["metric"])
        ctx.add_usage(input_tokens=2)
        return value

    @scorer(name="evidence", version="1")
    def evidence(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
        return ScoreValue(1, passed=True, data=FIXTURE["scoreData"])

    class MutationCheck:
        name = "attempt mutation"

        def evaluate(self, rows: Sequence[CaseResult]) -> ScoreValue:
            overwrite(rows[0])
            return ScoreValue(1, passed=True)

    class NoViolations:
        name = "no violations"

        def evaluate(self, rows: Sequence[CaseResult]) -> ScoreValue:
            return ScoreValue(0, rows[0].trials[0].scores[0].data["violations"] == 0)

    case = EvalCase[str, str](id="a", input="input")
    run = await start_run(
        EvalDefinition(
            "immutable evidence",
            Dataset(cases=[case]),
            task,
            [evidence],
            checks=[MutationCheck(), NoViolations()],
        ),
        reporters=[Immediate(), Queued()],
    )
    completed = await run.run_case(case)
    overwrite(completed)
    finishing = asyncio.create_task(run.finish())
    gate.set()
    result = await finishing
    trial = result.cases[0].trials[0]
    assert trial.scores[0].data == FIXTURE["scoreData"]
    assert len(trial.scores) == 1
    attachment = next(item for item in trial.attachments if item.name == "evidence")
    assert attachment.value == FIXTURE["attachment"]
    assert trial.metrics == {"violations": FIXTURE["metric"]}
    assert trial.usage is not None
    assert trial.usage.input_tokens == 2
    assert result.checks[1].outcome == FIXTURE["checkOutcome"]
    assert result.summary.ok is FIXTURE["ok"]
    for delivered in (events, queued):
        event = next(item for item in delivered if item["type"] == "TrialCompleted")
        assert event["scores"][0]["data"] == FIXTURE["scoreData"]
        attachment_event = next(
            item
            for item in delivered
            if item["type"] == "AttachmentAdded" and item["name"] == "evidence"
        )
        assert attachment_event["value"] == FIXTURE["attachment"]


@asynctest
async def test_heap_operation_cannot_hide_a_violation_from_the_next_check() -> None:
    loop = asyncio.get_running_loop()
    delivered = asyncio.Event()
    release = asyncio.Event()
    immediate: list[list[int]] = []
    queued: list[list[int]] = []

    class Immediate:
        async def on_event(self, event: Any) -> None:
            if event["type"] == "TrialCompleted":
                immediate.append(event["scores"][0]["data"])
                delivered.set()

    class Queued:
        async def on_event(self, event: Any) -> None:
            await release.wait()
            if event["type"] == "TrialCompleted":
                queued.append(event["scores"][0]["data"])

    @scorer(name="evidence", version="1")
    def evidence(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True, data=[2])

    class HeapCheck:
        name = "heap operation"

        def evaluate(self, rows: Sequence[CaseResult]) -> ScoreValue:
            pop_heap(rows[0].trials[0].scores[0].data)
            return ScoreValue(1, passed=True)

    class NoViolations:
        name = "no violations"

        def evaluate(self, rows: Sequence[CaseResult]) -> ScoreValue:
            loop.call_soon_threadsafe(release.set)
            seen = rows[0].trials[0].scores[0].data
            return ScoreValue(0, passed=not seen)

    case = EvalCase[str, str](id="a", input="a")
    run = await start_run(
        EvalDefinition(
            "heap evidence",
            Dataset(cases=[case]),
            lambda value: value,
            [evidence],
            checks=[HeapCheck(), NoViolations()],
        ),
        reporters=[Immediate(), Queued()],
    )
    await run.run_case(case)
    await delivered.wait()
    assert immediate == [[2]]
    result = await run.finish()
    assert [check.outcome for check in result.checks] == ["pass", "fail"]
    assert result.summary.ok is False
    assert result.cases[0].trials[0].scores[0].data == [2]
    assert immediate == queued == [[2]]


@asynctest
async def test_score_data_returned_to_a_body_is_detached() -> None:
    reporter = MemoryReporter()

    @scorer(name="diagnostic", version="1")
    def diagnostic(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True, data=[2])

    async def body(test: EvalTestContext) -> None:
        score = await test.score(diagnostic, "answer")
        pop_heap(score.data)

    suite = create_eval_suite(
        eval_settings("detached body score", task=lambda value: value),
        [("a", CaseMarks())],
        reporters=[reporter],
    )
    assert (await suite.cases[0].run(body)).status == "pass"
    assert await suite.close() == []
    completed = next(e for e in reporter.events if e["type"] == "TrialCompleted")
    assert completed["scores"][0]["data"] == [2]


@asynctest
async def test_reporters_cannot_edit_each_others_queued_events() -> None:
    mutated = asyncio.Event()
    observed: dict[str, Any] = {}

    class Mutating:
        async def on_event(self, event: Any) -> None:
            event["modified"] = True
            kind = event["type"]
            if kind == "AttachmentAdded":
                event["value"].clear()
            elif kind == "TrialCompleted":
                event["scores"][0]["data"].clear()
            elif kind == "CheckCompleted":
                event["data"].clear()
            elif kind == "RunCompleted":
                event["summary"]["cases"].clear()
                mutated.set()

    class Observing:
        async def on_event(self, event: Any) -> None:
            await mutated.wait()
            observed[event["type"]] = event

    def task(value: str, ctx: TrialContext) -> str:
        ctx.attach("trace", [1])
        return value

    @scorer(name="diagnostic", version="1")
    def diagnostic(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True, data=[2])

    class ReportedCheck:
        name = "aggregate"

        def evaluate(self, _: Sequence[CaseResult]) -> ScoreValue:
            return ScoreValue(1, passed=True, data=[3])

    case = EvalCase[str, str](id="a", input="a")
    run = await start_run(
        EvalDefinition(
            "separate reporters",
            Dataset(cases=[case]),
            task,
            [diagnostic],
            checks=[ReportedCheck()],
        ),
        reporters=[Mutating(), Observing()],
    )
    await run.run_case(case)
    result = await run.finish()
    assert all("modified" not in event for event in observed.values())
    assert observed["AttachmentAdded"]["value"] == {"input": "a", "output": "a"}
    assert observed["TrialCompleted"]["scores"][0]["data"] == [2]
    assert observed["CheckCompleted"]["data"] == [3]
    assert observed["RunCompleted"]["summary"]["cases"]["pass"] == 1
    assert result.cases[0].trials[0].scores[0].data == [2]
    assert result.checks[0].data == [3]
    assert result.summary.cases["pass"] == 1


@asynctest
async def test_each_finish_caller_gets_a_fresh_view_of_the_cached_result() -> None:
    @scorer(name="diagnostic", version="1")
    def diagnostic(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True, data={"nested": [2]})

    class ReportedCheck:
        name = "aggregate"

        def evaluate(self, _: Sequence[CaseResult]) -> ScoreValue:
            return ScoreValue(1, passed=True, data=[3])

    case = EvalCase[str, str](id="a", input="a")
    run = await start_run(
        EvalDefinition(
            "separate finish callers",
            Dataset(cases=[case]),
            lambda value: value,
            [diagnostic],
            checks=[ReportedCheck()],
        )
    )
    await run.run_case(case)
    first, second = await asyncio.gather(run.finish(), run.finish())
    first.cases[0].trials[0].scores[0].data["nested"].clear()
    first.cases[0].trials[0].attachments[0].value.clear()
    first.checks[0].data.clear()
    cast(Any, first.summary.cases).clear()
    cast(Any, first.summary.checks).clear()

    for view in (second, await run.finish()):
        assert view.cases[0].trials[0].scores[0].data == {"nested": [2]}
        assert view.cases[0].trials[0].attachments[0].value == {"input": "a", "output": "a"}
        assert view.checks[0].data == [3]
        assert view.summary.cases["pass"] == view.summary.checks["pass"] == 1


@asynctest
async def test_checks_receive_only_the_type_and_message_of_a_retained_exception() -> None:
    failure = AssertionError("body diagnostic")
    seen: list[object] = []

    class Inspect:
        def __init__(self, name: str) -> None:
            self.name = name

        def evaluate(self, rows: Sequence[CaseResult]) -> ScoreValue:
            exception = rows[0].trials[0].exception
            seen.append(exception)
            if self.name == "first" and isinstance(exception, BaseException):
                exception.args = ("corrupted",)
                exception.__traceback__ = None
            return ScoreValue(1, passed=True)

    async def body(_: EvalTestContext) -> None:
        raise failure

    suite = create_eval_suite(
        eval_settings(
            "detached exception",
            task=lambda value: value,
            checks=[Inspect("first"), Inspect("second")],
        ),
        [("a", CaseMarks())],
    )
    with pytest.raises(AssertionError, match="body diagnostic"):
        await suite.cases[0].run(body)
    assert await suite.close() == []
    assert failure.args == ("body diagnostic",)
    assert failure.__traceback__ is not None
    assert seen == [ErrorInfo("AssertionError", "body diagnostic")] * 2
    assert seen[0] is not seen[1]


@asynctest
async def test_recorded_run_output_is_the_same_snapshot_that_was_checked() -> None:
    reads = 0

    class ChangingOutput(dict[str, Any]):
        def __getitem__(self, key: str) -> Any:
            nonlocal reads
            reads += 1
            return super().__getitem__(key) if reads == 1 else {0}

    @scorer(name="pass", version="1")
    def passes(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    case = EvalCase[str, str](id="a", input="a")
    reporter = MemoryReporter()
    run = await start_run(
        EvalDefinition(
            "single run read", Dataset(cases=[case]), lambda _: ChangingOutput(answer=[1]), [passes]
        ),
        reporters=[reporter],
    )
    row = await run.run_case(case)
    assert row.trials[0].attachments[0].value == {"input": "a", "output": {"answer": [1]}}
    assert reads == 1
    await run.finish()
    attachment = next(event for event in reporter.events if event["type"] == "AttachmentAdded")
    assert attachment["value"] == {"input": "a", "output": {"answer": [1]}}
    assert reads == 1


@asynctest
async def test_snapshot_distinguishes_fresh_containers_from_shared_ones() -> None:
    expected = FIXTURE["snapshot"]

    class DefensiveCopy(dict[str, list[int]]):
        def __getitem__(self, key: str) -> list[int]:
            values = super().__getitem__(key)
            return values.copy() if key in ("clean", "violation") else values

    shared = expected["witness"]
    payload = DefensiveCopy(
        clean=expected["clean"], violation=expected["violation"], witness=shared, witness2=shared
    )

    @scorer(name="evidence", version="1")
    def evidence(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True, data=payload)

    class NoViolations:
        name = "no violations"

        def evaluate(self, rows: Sequence[CaseResult]) -> ScoreValue:
            data = rows[0].trials[0].scores[0].data
            return ScoreValue(0, passed=not any(data["violation"]))

    case = EvalCase[str, str](id="a", input="a")
    reporter = MemoryReporter()
    run = await start_run(
        EvalDefinition(
            "snapshot identity",
            Dataset(cases=[case]),
            lambda _: payload,
            [evidence],
            checks=[NoViolations()],
        ),
        reporters=[reporter],
    )
    await run.run_case(case)
    result = await run.finish()
    assert result.checks[0].outcome == "fail"
    assert result.summary.ok is False
    recorded = {**expected, "witness2": shared}
    attachment = next(event for event in reporter.events if event["type"] == "AttachmentAdded")
    trial = next(event for event in reporter.events if event["type"] == "TrialCompleted")
    assert attachment["value"] == {"input": "a", "output": recorded}
    assert trial["scores"][0]["data"] == recorded


@asynctest
async def test_each_scorer_receives_the_original_task_output() -> None:
    fixture = FIXTURE["scorerOutput"]
    output: str = fixture["output"]
    seen: list[str] = []

    @scorer(name="normalized", version="1")
    def normalized(case: EvalCase[str, str], value: str, *_: Any) -> ScoreValue:
        value = value.strip()
        return ScoreValue(1, passed=value == case.expected)

    @scorer(name="strict", version="1")
    def strict(case: EvalCase[str, str], value: str, *_: Any) -> ScoreValue:
        seen.append(value)
        return ScoreValue(0, passed=value == case.expected)

    case = EvalCase[str, str](id="a", input="a", expected=fixture["expected"])
    reporter = MemoryReporter()
    run = await start_run(
        EvalDefinition(
            "isolated scorer arguments",
            Dataset(cases=[case]),
            lambda _: output,
            [normalized, strict],
        ),
        reporters=[reporter],
    )
    result = await run.run_case(case)
    finished = await run.finish()
    assert seen == [output]
    assert [score.passed for score in result.trials[0].scores] == fixture["passes"]
    assert finished.summary.ok is False
    attachment = next(event for event in reporter.events if event["type"] == "AttachmentAdded")
    assert attachment["value"] == {"input": "a", "output": output}
