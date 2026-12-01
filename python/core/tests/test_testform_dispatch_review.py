"""The worker dispatch of a test body and scorer rechecks its effective deadline."""

from __future__ import annotations

import asyncio
import inspect
import json
import threading
from collections.abc import Callable, Coroutine, Generator
from types import SimpleNamespace
from typing import Any

import pytest

from python.core.tests.support import SPEC, asynctest, scripted_eval
from trialkit.core import EvalCase, ScoreValue, TrialContext, _context, _run, _trial, _util, scorer
from trialkit.core._events import EventBus
from trialkit.core._testform import BodyProgram, EvalTestContext
from trialkit.core.adapter import start_run

CONTRACT = json.loads((SPEC / "fixtures/test-form-dispatch.json").read_text("utf-8"))


@pytest.mark.parametrize("stage", ["body", "scorer"])
@pytest.mark.parametrize("row", CONTRACT["rows"])
@asynctest
async def test_queued_testform_dispatch(
    stage: str, row: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    now = 0.0
    entries: list[str] = []
    clock = SimpleNamespace(perf_counter=lambda: now)
    for module in (_run, _trial, _context):
        monkeypatch.setattr(module, "time", clock)
    call_thread = _util.call_in_thread

    async def queued(function: Callable[[], Any]) -> Any:
        # The trial/program started on time; only the actual plain callback enters this queue.
        nonlocal now
        now = row["elapsedMs"] / 1000
        return await call_thread(function)

    monkeypatch.setattr(_util, "call_in_thread", queued)

    def body(_ctx: EvalTestContext) -> None:
        entries.append("body")

    @scorer(name="queued scorer", version="1")
    def passing(*_: Any) -> ScoreValue:
        entries.append("scorer")
        return ScoreValue(1, passed=True)

    async def scoring_body(ctx: EvalTestContext) -> None:
        await ctx.score(passing, "ok")

    definition, _ = scripted_eval({"a": ["pass"]})
    case = definition.dataset.cases[0]
    program = BodyProgram(
        case=case,
        body=body if stage == "body" else scoring_body,
        task=definition.task,
        task_takes_context=True,
        assertion_errors=(AssertionError,),
    )
    run = await start_run(definition, run_timeout_ms=CONTRACT["runTimeoutMs"])
    await run.run_case(case, program=program)
    result = await run.finish()
    assert entries == [stage] * row["entries"]
    assert result.summary.stopped_by == row["stoppedBy"]
    assert result.cases[0].outcome == ("pass" if row["entries"] else "error")


def _callback_program(stage: str, callback: Callable[..., Any]) -> BodyProgram:
    passing = scorer(name="queued scorer", version="1")(callback)

    async def scoring_body(ctx: EvalTestContext) -> None:
        await ctx.score(passing, "ok")

    return BodyProgram(
        case=EvalCase("a", "a"),
        body=callback if stage == "body" else scoring_body,
        task=lambda value: value,
        task_takes_context=False,
        assertion_errors=(AssertionError,),
    )


@pytest.mark.parametrize("stage", ["body", "scorer"])
@asynctest
async def test_worker_checks_deadline_after_submission(
    stage: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    submitted = asyncio.Event()
    queued: list[Callable[[], None]] = []
    entries: list[str] = []

    def submit(work: Callable[[], None]) -> None:
        queued.append(work)
        submitted.set()

    def callback(*_: Any) -> ScoreValue:
        entries.append(stage)
        return ScoreValue(1, passed=True)

    monkeypatch.setattr(_util, "_start_thread", submit)
    ctx = TrialContext("a", 1)
    ctx._deadline = float("inf")
    pending = asyncio.create_task(_callback_program(stage, callback).execute(ctx))
    await submitted.wait()
    ctx._deadline = 0
    queued.pop(0)()
    with pytest.raises(asyncio.CancelledError, match="stopped before callback dispatch"):
        await pending
    assert entries == []


@pytest.mark.parametrize("stage", ["body", "scorer"])
@pytest.mark.parametrize("kind", ["async callable", "returned coroutine"])
@pytest.mark.parametrize("expired", [False, True])
@asynctest
async def test_returned_coroutine_checks_deadline_after_worker_handoff(
    stage: str, kind: str, *, expired: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    submitted = asyncio.Event()
    queued: list[Callable[[], None]] = []
    entries: list[str] = []
    created: list[Coroutine[Any, Any, ScoreValue]] = []

    def submit(work: Callable[[], None]) -> None:
        queued.append(work)
        submitted.set()

    class AsyncCallback:
        async def __call__(self, *_: Any) -> ScoreValue:
            entries.append(stage)
            return ScoreValue(1, passed=True)

    def callback(*args: Any) -> Coroutine[Any, Any, ScoreValue]:
        result = AsyncCallback()(*args)
        created.append(result)
        return result

    monkeypatch.setattr(_util, "_start_thread", submit)
    ctx = TrialContext("a", 1)
    ctx._deadline = float("inf")
    program = _callback_program(stage, AsyncCallback() if kind == "async callable" else callback)
    pending = asyncio.create_task(program.execute(ctx))
    await submitted.wait()
    # The worker enters on time and returns an unstarted coroutine. Expire the deadline before
    # the worker's posted result can wake the event-loop consumer.
    queued.pop(0)()
    if expired:
        ctx._deadline = 0
        with pytest.raises(asyncio.CancelledError, match="stopped before callback dispatch"):
            await pending
    else:
        assert (await pending).outcome == "pass"
    assert entries == ([] if expired else [stage])
    assert all(inspect.getcoroutinestate(value) == inspect.CORO_CLOSED for value in created)


@pytest.mark.parametrize("stage", ["body", "scorer"])
@pytest.mark.parametrize("elapsed", [0.05, 0.051])
@asynctest
async def test_marked_sync_callable_rechecks_its_returned_coroutine(
    stage: str, elapsed: float
) -> None:
    mark = getattr(inspect, "markcoroutinefunction", None)
    if mark is None:
        pytest.skip("inspect.markcoroutinefunction requires Python 3.12")
    now = 0.0
    entries: list[str] = []
    created: list[Coroutine[Any, Any, ScoreValue]] = []

    async def body() -> ScoreValue:
        entries.append(stage)
        return ScoreValue(1, passed=True)

    def factory(*_: Any) -> Coroutine[Any, Any, ScoreValue]:
        nonlocal now
        result = body()
        created.append(result)
        now = elapsed
        return result

    ctx = TrialContext("a", 1)
    ctx._deadline = 0.05
    ctx._dispatch_clock = lambda: now
    program = _callback_program(stage, mark(factory))
    if elapsed > 0.05:
        with pytest.raises(asyncio.CancelledError, match="stopped before callback dispatch"):
            await program.execute(ctx)
    else:
        assert (await program.execute(ctx)).outcome == "pass"
    assert entries == ([] if elapsed > 0.05 else [stage])
    assert len(created) == 1
    assert inspect.getcoroutinestate(created[0]) == inspect.CORO_CLOSED


@pytest.mark.parametrize("stage", ["body", "scorer"])
@pytest.mark.parametrize("state", ["queued", "blocked"])
@asynctest
async def test_refused_returned_task_cannot_finish_after_the_trial(
    stage: str, state: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    mark = getattr(inspect, "markcoroutinefunction", None)
    if mark is None:
        pytest.skip("inspect.markcoroutinefunction requires Python 3.12")
    now = 0.0
    entries: list[str] = []
    entered = asyncio.Event()
    release = asyncio.Event()
    task: asyncio.Task[ScoreValue] | None = None
    monkeypatch.setattr(_trial, "time", SimpleNamespace(perf_counter=lambda: now))

    async def work() -> ScoreValue:
        entries.append("entered")
        entered.set()
        await release.wait()
        entries.append("finished")
        return ScoreValue(1, passed=True)

    if state == "blocked":
        task = asyncio.create_task(work())
        await entered.wait()

    def factory(*_: Any) -> asyncio.Task[ScoreValue]:
        nonlocal now, task
        if task is None:
            task = asyncio.create_task(work())
        now = 0.051
        return task

    bus = EventBus("refused task", [])
    try:
        result = await _trial.run_trial(
            case_id="a",
            program=_callback_program(stage, mark(factory)),
            trial=1,
            timeout_ms=50,
            bus=bus,
            origin=0,
        )
        assert not isinstance(result, _trial.Skipped)
        assert result.error is not None
        assert result.error.name == "TimeoutError"
        assert task is not None
        release.set()
        await asyncio.gather(task, return_exceptions=True)
        assert task.cancelled()
        assert entries == (["entered"] if state == "blocked" else [])
    finally:
        if task is not None:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        await bus.close()


@pytest.mark.parametrize("stage", ["body", "scorer"])
@pytest.mark.parametrize("state", ["pending", "failed"])
@asynctest
async def test_refused_returned_future_is_cancelled_or_its_error_is_observed(
    stage: str, state: str
) -> None:
    mark = getattr(inspect, "markcoroutinefunction", None)
    if mark is None:
        pytest.skip("inspect.markcoroutinefunction requires Python 3.12")
    now = 0.0
    exception_reads = 0

    class ObservedFuture(asyncio.Future[ScoreValue]):
        def exception(self) -> BaseException | None:
            nonlocal exception_reads
            exception_reads += 1
            return super().exception()

    future = ObservedFuture()
    if state == "failed":
        future.set_exception(RuntimeError("returned future failed"))

    def factory(*_: Any) -> asyncio.Future[ScoreValue]:
        nonlocal now
        now = 0.051
        return future

    ctx = TrialContext("a", 1)
    ctx._deadline = 0.05
    ctx._dispatch_clock = lambda: now
    try:
        with pytest.raises(asyncio.CancelledError, match="stopped before callback dispatch"):
            await _callback_program(stage, mark(factory)).execute(ctx)
        # Drain callbacks queued by refusal cleanup, without a sleep or a GC-dependent warning.
        loop = asyncio.get_running_loop()
        observed: asyncio.Future[None] = loop.create_future()
        loop.call_soon(observed.set_result, None)
        await observed
        if state == "failed":
            assert exception_reads == 1
        else:
            assert future.cancelled()
    finally:
        future.cancel()
        if not future.cancelled():
            future.exception()


@pytest.mark.parametrize("stage", ["body", "scorer"])
@asynctest
async def test_refused_other_awaitable_is_not_awaited(stage: str) -> None:
    mark = getattr(inspect, "markcoroutinefunction", None)
    if mark is None:
        pytest.skip("inspect.markcoroutinefunction requires Python 3.12")
    now = 0.0
    awaited: list[str] = []
    value: asyncio.Future[ScoreValue] = asyncio.get_running_loop().create_future()
    value.set_result(ScoreValue(1, passed=True))

    class OtherAwaitable:
        def __await__(self) -> Generator[Any, None, ScoreValue]:
            awaited.append(stage)
            return value.__await__()

    def factory(*_: Any) -> OtherAwaitable:
        nonlocal now
        now = 0.051
        return OtherAwaitable()

    ctx = TrialContext("a", 1)
    ctx._deadline = 0.05
    ctx._dispatch_clock = lambda: now
    with pytest.raises(asyncio.CancelledError, match="stopped before callback dispatch"):
        await _callback_program(stage, mark(factory)).execute(ctx)
    assert awaited == []


@pytest.mark.parametrize("stage", ["body", "scorer"])
@pytest.mark.parametrize("kind", ["task", "pending future", "failed future"])
@asynctest
async def test_worker_returned_task_or_future_is_refused_after_the_deadline(
    stage: str, kind: str
) -> None:
    now = 0.0
    loop_thread = threading.get_ident()
    entries: list[str] = []
    entered = asyncio.Event()
    release = asyncio.Event()
    exception_reads = 0

    async def work() -> ScoreValue:
        entries.append("entered")
        entered.set()
        await release.wait()
        entries.append("finished")
        return ScoreValue(1, passed=True)

    class ObservedFuture(asyncio.Future[ScoreValue]):
        def exception(self) -> BaseException | None:
            nonlocal exception_reads
            exception_reads += 1
            return super().exception()

    returned: asyncio.Future[ScoreValue]
    if kind == "task":
        returned = asyncio.create_task(work())
        await entered.wait()
    else:
        returned = ObservedFuture()
        if kind == "failed future":
            returned.set_exception(RuntimeError("worker returned a failed future"))

    def factory(*_: Any) -> asyncio.Future[ScoreValue]:
        nonlocal now
        assert threading.get_ident() != loop_thread
        now = 0.051
        return returned

    ctx = TrialContext("a", 1)
    ctx._deadline = 0.05
    ctx._dispatch_clock = lambda: now
    try:
        with pytest.raises(asyncio.CancelledError, match="stopped before callback dispatch"):
            await _callback_program(stage, factory).execute(ctx)
        if kind == "task":
            release.set()
            await asyncio.gather(returned, return_exceptions=True)
            assert entries == ["entered"]
            assert returned.cancelled()
        else:
            loop = asyncio.get_running_loop()
            observed: asyncio.Future[None] = loop.create_future()
            loop.call_soon(observed.set_result, None)
            await observed
            if kind == "failed future":
                assert exception_reads == 1
            else:
                assert returned.cancelled()
    finally:
        returned.cancel()
        await asyncio.gather(returned, return_exceptions=True)
