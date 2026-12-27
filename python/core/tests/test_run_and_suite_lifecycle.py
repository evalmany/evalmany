"""Regression tests for the core review's run and result boundaries."""

from __future__ import annotations

import asyncio
import gc
import json
import threading
import weakref
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any

import pytest

from evalmany.core import (
    AtLeast,
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TokenUsage,
    TrialContext,
    rate,
    run_eval,
    scorer,
)
from evalmany.core import _context as context_module
from evalmany.core import _run as run_module
from evalmany.core import _trial as trial_module
from evalmany.core.adapter import CaseMarks, create_eval_suite, create_suite, eval_settings
from python.core.tests.support import SPEC, MemoryReporter, asynctest

DEADLINE = json.loads((SPEC / "fixtures/run-deadline.json").read_text("utf-8"))


@pytest.mark.parametrize("row", DEADLINE["rows"])
@asynctest
async def test_run_deadline_without_timer(
    row: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    now = 0.0
    task_calls = scorer_calls = 0
    clock = SimpleNamespace(perf_counter=lambda: now)
    for module in (run_module, trial_module, context_module):
        monkeypatch.setattr(module, "time", clock)

    async def task(_: str) -> str:
        nonlocal now, task_calls
        task_calls += 1
        now = row["elapsedMs"] / 1000
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        nonlocal scorer_calls
        scorer_calls += 1
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "deadline",
            Dataset(cases=[EvalCase(id=id, input=id) for id in ("a", "b")]),
            task,
            [passing],
        ),
        run_timeout_ms=DEADLINE["runTimeoutMs"],
        trial_timeout_ms=DEADLINE["trialTimeoutMs"],
    )
    assert result.summary.ok is row["ok"]
    assert result.summary.stopped_by == row.get("stoppedBy")
    assert task_calls == row["taskCalls"]
    assert scorer_calls == row["scorerCalls"]
    assert result.reporter_errors == ()


@pytest.mark.parametrize("row", DEADLINE["overlap"])
@asynctest
async def test_earlier_cutoff_when_both_deadlines_are_due(
    row: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    now = 0.0
    scorer_calls = 0
    monkeypatch.setattr(run_module, "time", SimpleNamespace(perf_counter=lambda: now))

    async def task(value: str) -> str:
        nonlocal now
        now = row["elapsedMs"] / 1000
        return value

    @scorer(name="unexpected", version="1")
    def unexpected(*_: Any) -> ScoreValue:
        nonlocal scorer_calls
        scorer_calls += 1
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition("overlap", Dataset(cases=[EvalCase("a", "a")]), task, [unexpected]),
        run_timeout_ms=DEADLINE["runTimeoutMs"],
        trial_timeout_ms=row["trialTimeoutMs"],
    )
    error = result.cases[0].trials[0].error
    assert error is not None
    assert error.message == row["error"]
    assert result.summary.stopped_by == row.get("stoppedBy")
    assert scorer_calls == 0


@pytest.mark.parametrize("row", DEADLINE["afterFinish"])
@asynctest
async def test_active_work_keeps_its_trial_deadline_after_finish(
    row: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    now = 0.0
    entered = asyncio.Event()
    release = asyncio.Event()
    scorer_calls = 0
    monkeypatch.setattr(run_module, "time", SimpleNamespace(perf_counter=lambda: now))

    async def task(value: str) -> str:
        if row["stage"] == "task":
            entered.set()
            await release.wait()
            if row["outcome"] == "fail":
                raise ValueError("user failure")
        return value

    @scorer(name="score", version="1")
    async def score(*_: Any) -> ScoreValue:
        nonlocal scorer_calls
        scorer_calls += 1
        if row["stage"] == "scorer":
            entered.set()
            await release.wait()
        return ScoreValue(1, passed=True)

    case = EvalCase("a", "a")
    run = await run_module.start_run(
        EvalDefinition("finish with active work", Dataset(cases=[case]), task, [score]),
        run_timeout_ms=DEADLINE["runTimeoutMs"],
        trial_timeout_ms=DEADLINE["trialTimeoutMs"],
    )
    running = asyncio.create_task(run.run_case(case))
    await entered.wait()
    finished = await run.finish()
    now = row["elapsedMs"] / 1000
    release.set()
    result = await running
    assert len(result.trials) == 1
    trial = result.trials[0]
    assert trial.outcome == row["outcome"]
    assert (trial.error.message if trial.error else None) == row.get("error")
    assert scorer_calls == row["scorerCalls"]
    assert finished.cases == ()
    assert finished.summary.stopped_by is None


@pytest.mark.parametrize("action", DEADLINE["finishPublication"]["actions"])
@asynctest
async def test_finish_excludes_late_trial_work(action: str) -> None:
    contract = DEADLINE["finishPublication"]
    recorded = contract["recordedTrialUsage"]
    late_usage = contract["lateTrialUsage"]
    ledger = contract["ledger"]
    first, late = (EvalCase(value, value) for value in ("first", "late"))
    entered, release, checking = asyncio.Event(), asyncio.Event(), asyncio.Event()
    checked = threading.Event()
    active: TrialContext | None = None
    loop = asyncio.get_running_loop()
    reporter = MemoryReporter()

    async def task(value: str, ctx: TrialContext) -> str:
        nonlocal active
        if value == "late":
            ctx.attach("before finish", value)
            active = ctx
            entered.set()
            await release.wait()
        else:
            ctx.add_usage(recorded["inputTokens"], recorded["outputTokens"], cost=recorded["cost"])
        return value

    @scorer(name="score", version="1")
    async def score(_case: EvalCase[str, Any], value: str, ctx: TrialContext) -> ScoreValue:
        if value == "late":
            ctx.add_usage(
                late_usage["inputTokens"], late_usage["outputTokens"], cost=late_usage["cost"]
            )
        return ScoreValue(1, passed=True)

    def where(case: EvalCase[str, Any]) -> bool:
        if case.id != "first":
            return False
        assert active is not None
        active.attach("during finish", "late")
        loop.call_soon_threadsafe(checking.set)
        assert checked.wait(3), "the late trial did not settle"
        return True

    definition = EvalDefinition(
        "finish isolates ongoing work",
        Dataset(cases=[first, late]),
        task,
        [score],
        checks=[rate("first case", where=where).at_least(1)],
        trials=contract["trials"],
        early_stop=False,
    )
    run = await run_module.start_run(
        definition, reporters=[reporter], token_budget=contract["tokenBudget"]
    )
    assert (await run.run_case(first)).outcome == "pass"
    running = asyncio.create_task(run.run_case(late))
    await entered.wait()
    finishing = asyncio.create_task(run.finish())
    try:
        await checking.wait()
        if action == "cancel":
            running.cancel("caller cancelled")
            with pytest.raises(asyncio.CancelledError, match="caller cancelled"):
                await running
        else:
            release.set()
            case = await running
            assert len(case.trials) == 1
            trial = case.trials[0]
            assert trial.outcome == "pass"
            assert trial.usage == TokenUsage(
                late_usage["inputTokens"], late_usage["outputTokens"], cost=late_usage["cost"]
            )
            assert any(attachment.name == "during finish" for attachment in trial.attachments)
    finally:
        release.set()
        checked.set()
        result = await finishing
    expected = TokenUsage(ledger["inputTokens"], ledger["outputTokens"], cost=ledger["cost"])
    assert run._usage.snapshot() == expected
    assert run._task_usage.snapshot() == expected
    assert not run._scorer_usage.recorded
    assert [case.case_id for case in result.cases] == contract["caseIds"]
    assert result.summary.usage == expected
    assert result.summary.usage_by is None
    assert result.checks[0].outcome == "pass"
    assert result.summary.stopped_by is None
    assert result.summary.ok
    if action == "settle":
        assert case.outcome == "error"
        assert case.reason == contract["caseReason"]
    assert [
        event["type"] for event in reporter.events if event.get("caseId") == late.id
    ] == contract["lateEvents"]


@asynctest
async def test_preserves_an_earlier_run_cutoff_after_finish(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    contract = DEADLINE["cutoffBeforeFinish"]
    now = 0.0
    monkeypatch.setattr(run_module, "time", SimpleNamespace(perf_counter=lambda: now))
    entered = asyncio.Event()
    active, probe = (EvalCase(value, value) for value in ("active", "probe"))

    async def task(value: str) -> str:
        entered.set()
        await asyncio.Event().wait()
        return value

    @scorer(name="score", version="1")
    async def score(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    run = await run_module.start_run(
        EvalDefinition(
            "early cutoff, late trial",
            Dataset(cases=[active, probe]),
            task,
            [score],
            error_retries=1,
        ),
        run_timeout_ms=contract["runTimeoutMs"],
    )
    running = asyncio.create_task(run.run_case(active))
    await entered.wait()
    now = contract["elapsedMs"] / 1000
    assert (await run.run_case(probe)).reason == contract["trialError"]
    finished = await run.finish()
    result = await running
    assert result.outcome == "skip"
    assert result.reason == contract["caseReason"]
    error = result.trials[0].error
    assert error is not None
    assert error.message == contract["trialError"]
    assert all(case.case_id != active.id for case in finished.cases)
    assert finished.summary.stopped_by == contract["stoppedBy"]


@pytest.mark.parametrize("row", DEADLINE["timerBeforeFinish"])
@asynctest
async def test_timer_cut_just_before_finish(
    row: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    contract = DEADLINE["cutoffBeforeFinish"]
    now = 0.0
    monkeypatch.setattr(run_module, "time", SimpleNamespace(perf_counter=lambda: now))
    entered, release = asyncio.Event(), asyncio.Event()
    first, late = (EvalCase(value, value) for value in ("first", "late"))

    async def task(value: str) -> str:
        if value == "late":
            entered.set()
            await release.wait()
        return value

    @scorer(name="score", version="1")
    async def score(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    run = await run_module.start_run(
        EvalDefinition("timer just before finish", Dataset(cases=[first, late]), task, [score]),
        run_timeout_ms=contract["runTimeoutMs"],
    )
    assert (await run.run_case(first)).outcome == "pass"
    running = asyncio.create_task(run.run_case(late)) if row["active"] else None
    try:
        if running is not None:
            await entered.wait()
        now = contract["elapsedMs"] / 1000
        run._wake_run_deadline()
        finished = await run.finish()
    finally:
        release.set()
        if running is not None:
            error = (await running).trials[0].error
            assert error is not None
            assert error.message == contract["trialError"]
    assert [case.case_id for case in finished.cases] == ["first"]
    assert finished.summary.stopped_by == row.get("stoppedBy")
    assert finished.summary.ok is row["ok"]


@asynctest
async def test_ended_trial_context_does_not_retain_its_run() -> None:
    held: list[Callable[[str], None]] = []

    async def task(value: str, ctx: TrialContext) -> str:
        held.append(ctx.log)
        return value

    @scorer(name="score", version="1")
    async def score(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    case: EvalCase[str, None] = EvalCase("a", "a")
    run = await run_module.start_run(
        EvalDefinition("context", Dataset(cases=[case]), task, [score])
    )
    reference = weakref.ref(run)
    assert (await run.run_case(case)).outcome == "pass"
    await run.finish()
    del run
    # Let the event loop release the finished task handles before checking reachability.
    await asyncio.sleep(0)
    gc.collect()
    assert reference() is None
    (log,) = held
    log("after the run was collected")


@asynctest
async def test_caller_cancellation_after_decided_verdict() -> None:
    contract = json.loads((SPEC / "fixtures/signal-after-verdict.json").read_text("utf-8"))
    reporter = MemoryReporter()
    calls = 0

    async def task(_: str) -> str:
        nonlocal calls
        calls += 1
        if calls == 2:
            owner.cancel()
            await asyncio.Event().wait()
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    owner = asyncio.create_task(
        run_eval(
            EvalDefinition(
                "cancelled",
                Dataset(cases=[EvalCase(id="a", input="a")]),
                task,
                [passing],
                trials=contract["trials"],
                verdict=AtLeast(contract["atLeast"]),
                early_stop=contract["earlyStop"],
            ),
            reporters=[reporter],
        )
    )
    with pytest.raises(asyncio.CancelledError):
        await owner
    summary = reporter.events[-1]["summary"]
    assert summary["ok"] is contract["ok"]
    assert summary["stoppedBy"] == contract["stoppedBy"]
    assert calls == 2


@pytest.mark.parametrize("guard_fired", [False, True])
@asynctest
async def test_case_cancellation_keeps_an_earlier_run_cut(
    *, guard_fired: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    entered = asyncio.Event()
    now = 0.0
    monkeypatch.setattr(run_module, "time", SimpleNamespace(perf_counter=lambda: now))

    async def task(value: str) -> str:
        nonlocal now
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            # Cleanup can cross a deadline after cancellation was delivered.
            now = 0.020
        return value

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    case = EvalCase("a", "a")
    run = await run_module.start_run(
        EvalDefinition("cancelled case", Dataset(cases=[case]), task, [passing]),
        run_timeout_ms=10,
    )
    owner = asyncio.create_task(run.run_case(case))
    await entered.wait()
    if guard_fired:
        now = 0.011
        run._wake_run_deadline()
    owner.cancel("caller request")
    with pytest.raises(asyncio.CancelledError, match="caller request"):
        await owner
    result = await run.finish()
    assert result.cases == ()
    assert result.summary.stopped_by == ("runTimeout" if guard_fired else "signal")


@pytest.mark.parametrize("form", ["definition", "body"])
@asynctest
async def test_suite_close_cancels_serial_work(form: str) -> None:
    contract = json.loads((SPEC / "fixtures/suite-close.json").read_text("utf-8"))
    entered = asyncio.Event()
    release = asyncio.Event()
    cleanup: list[int] = []
    reporter = MemoryReporter()
    calls = 0

    async def work(_: Any) -> str:
        nonlocal calls
        calls += 1
        entered.set()
        try:
            await release.wait()
        finally:
            for turn in range(3):
                await asyncio.sleep(0)
                cleanup.append(turn)
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    if form == "definition":
        definition_suite = create_suite(
            EvalDefinition(
                "closed",
                Dataset(cases=[EvalCase(id=id, input=id) for id in contract["caseIds"]]),
                work,
                [passing],
            ),
            reporters=[reporter],
        )
        close = definition_suite.close
        pending = asyncio.create_task(definition_suite.tests[0].run())
        later = definition_suite.tests[1].run
    else:
        body_suite = create_eval_suite(
            eval_settings("closed", task=lambda x: x, reporters=[reporter]),
            [(id, CaseMarks()) for id in contract["caseIds"]],
        )
        close = body_suite.close
        pending = asyncio.create_task(body_suite.cases[0].run(work))

        async def later() -> Any:
            return await body_suite.cases[1].run(work)

    await entered.wait()
    try:
        problems = await close()
        assert cleanup == [0, 1, 2]
        assert pending.done()
        assert problems == []
        assert (await later()).status == "skip"
        assert calls == 1
        assert [event["type"] for event in reporter.events] == contract["events"]
        assert reporter.events[-1]["summary"]["ok"] is contract["ok"]
        assert "stoppedBy" not in reporter.events[-1]["summary"]
    finally:
        release.set()
        await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.parametrize("kind", ["async", "awaitable", "rejected"])
@asynctest
async def test_predicates_must_be_synchronous(kind: str) -> None:
    from evalmany.core import rate

    contract = json.loads((SPEC / "fixtures/sync-predicates.json").read_text("utf-8"))
    assert kind in contract["kinds"]
    calls = 0

    async def asynchronous(_: Any) -> bool:
        return False

    async def rejected() -> bool:
        raise TypeError("predicate failed")

    def returning(_: Any) -> Any:
        return rejected() if kind == "rejected" else asynchronous(None)

    predicate = asynchronous if kind == "async" else returning

    def task(_: str) -> str:
        nonlocal calls
        calls += 1
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    definition = EvalDefinition(
        "predicates", Dataset(cases=[EvalCase(id="a", input="a")]), task, [passing]
    )
    with pytest.raises(TypeError, match=r"filter.*(async|awaitable)"):
        await run_eval(definition, filter=predicate)
    assert calls == contract["filterTaskCalls"]
    if kind == "async":
        with pytest.raises(TypeError, match=r"where.*async"):
            rate("all", where=predicate)
    else:
        result = await run_eval(
            EvalDefinition(
                "predicates",
                definition.dataset,
                task,
                [passing],
                checks=[rate("all", where=predicate).at_least(1)],
            )
        )
        assert result.checks[0].outcome == contract["whereOutcome"]
        assert result.checks[0].error_class == contract["whereErrorClass"]
        assert not result.summary.ok


@pytest.mark.parametrize("form", ["definition", "body"])
@pytest.mark.parametrize("fails", [False, True])
@asynctest
async def test_concurrent_suite_calls_share_inflight_result(form: str, *, fails: bool) -> None:
    entered = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    async def work(_: Any) -> str:
        nonlocal calls
        calls += 1
        entered.set()
        await release.wait()
        if fails:
            raise AssertionError("original failure")
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    if form == "definition":
        definition_suite = create_suite(
            EvalDefinition(
                "once",
                Dataset(cases=[EvalCase(id="a", input="a")]),
                work,
                [passing],
            )
        )
        invoke = definition_suite.tests[0].run
        close = definition_suite.close
    else:
        body_suite = create_eval_suite(
            eval_settings("once", task=lambda x: x),
            [("a", CaseMarks())],
        )

        async def invoke() -> Any:
            return await body_suite.cases[0].run(work)

        close = body_suite.close
    first = asyncio.create_task(invoke())
    await entered.wait()
    second = asyncio.create_task(invoke())
    await asyncio.sleep(0)
    release.set()
    one, two = await asyncio.gather(first, second, return_exceptions=True)
    assert calls == 1
    assert one is two
    if fails:
        assert isinstance(one, AssertionError)
        assert "original failure" in str(one)
        with pytest.raises(AssertionError) as replay:
            await invoke()
        assert replay.value is one
    else:
        assert not isinstance(one, BaseException)
        assert one.status == "pass"
        assert await invoke() is one
    await close()


@asynctest
async def test_shared_waiter_cancellation_propagates_and_cleans_up() -> None:
    entered = asyncio.Event()
    cleaned = asyncio.Event()
    calls = 0

    async def work(_: str) -> str:
        nonlocal calls
        calls += 1
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            await asyncio.sleep(0)
            cleaned.set()
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    suite = create_suite(
        EvalDefinition(
            "cancel-once",
            Dataset(cases=[EvalCase(id="a", input="a")]),
            work,
            [passing],
        )
    )
    first = asyncio.create_task(suite.tests[0].run())
    await entered.wait()
    second = asyncio.create_task(suite.tests[0].run())
    await asyncio.sleep(0)
    first.cancel()
    results = await asyncio.gather(first, second, return_exceptions=True)
    assert all(isinstance(result, asyncio.CancelledError) for result in results)
    assert cleaned.is_set()
    with pytest.raises(asyncio.CancelledError):
        await suite.tests[0].run()
    assert calls == 1
    assert any("run stopped early by signal" in line for line in await suite.close())


@asynctest
async def test_run_deadline_is_checked_before_each_trial(monkeypatch: pytest.MonkeyPatch) -> None:
    now = 0.0
    clock = SimpleNamespace(perf_counter=lambda: now)
    for module in (run_module, trial_module, context_module):
        monkeypatch.setattr(module, "time", clock)
    original = run_module.Run._record_trial
    calls = 0

    def record(self: Any, *args: Any) -> bool:
        nonlocal now
        accepted = original(self, *args)
        now = (DEADLINE["runTimeoutMs"] + 1) / 1000
        return accepted

    monkeypatch.setattr(run_module.Run, "_record_trial", record)

    async def task(_: str) -> str:
        nonlocal calls
        calls += 1
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    result = await run_eval(
        EvalDefinition(
            "boundary",
            Dataset(cases=[EvalCase(id="a", input="a")]),
            task,
            [passing],
            trials=2,
            early_stop=False,
        ),
        run_timeout_ms=DEADLINE["runTimeoutMs"],
    )
    assert not result.summary.ok
    assert result.summary.stopped_by == "runTimeout"
    assert calls == 1


@pytest.mark.parametrize("concurrency", [1, 2])
@asynctest
async def test_caller_cuts_first_trial_without_retries(concurrency: int) -> None:
    contract = json.loads((SPEC / "fixtures/abort-origin.json").read_text("utf-8"))
    reporter = MemoryReporter()
    calls = 0

    async def task(_: str) -> str:
        nonlocal calls
        calls += 1
        owner.cancel(contract["reason"])
        await asyncio.Event().wait()
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    owner = asyncio.create_task(
        run_eval(
            EvalDefinition(
                "first trial abort",
                Dataset(cases=[EvalCase(id="a", input="a")]),
                task,
                [passing],
                trials=contract["trials"],
                error_retries=0,
            ),
            concurrency=concurrency,
            reporters=[reporter],
        )
    )
    with pytest.raises(asyncio.CancelledError):
        await owner
    assert calls == 1
    assert reporter.events[-1]["summary"]["ok"] is contract["caller"]["ok"]
    assert reporter.events[-1]["summary"]["stoppedBy"] == contract["caller"]["stoppedBy"]
