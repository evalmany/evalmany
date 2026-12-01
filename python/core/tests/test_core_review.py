"""Regression tests for the core review's run and result boundaries."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import Any

import pytest

from python.core.tests.support import SPEC, MemoryReporter, asynctest
from trialkit.core import AtLeast, Dataset, EvalCase, EvalDefinition, ScoreValue, run_eval, scorer
from trialkit.core import _context as context_module
from trialkit.core import _run as run_module
from trialkit.core import _trial as trial_module
from trialkit.core.adapter import CaseMarks, create_eval_suite, create_suite, eval_settings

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
    from trialkit.core import rate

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
