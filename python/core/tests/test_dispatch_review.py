"""Queued callbacks check deadlines at entry, not only at scheduling."""

from __future__ import annotations

import asyncio
from collections.abc import Coroutine
from types import SimpleNamespace
from typing import Any

import pytest

from python.core.tests.support import asynctest
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    _context,
    _run,
    _trial,
    run_eval,
    scorer,
)
from trialkit.core._events import EventBus
from trialkit.core._results import TrialResult
from trialkit.core._trial import Executed, run_trial


@pytest.mark.parametrize("stage", ["task", "scorer"])
@pytest.mark.parametrize("elapsed", [0.05, 0.051])
@asynctest
async def test_dispatch_deadline(
    stage: str, elapsed: float, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = 0.0
    entries: list[str] = []
    clock = SimpleNamespace(perf_counter=lambda: now)
    for module in (_run, _trial, _context):
        monkeypatch.setattr(module, "time", clock)

    async def task(value: str) -> str:
        nonlocal now
        if stage == "task":
            entries.append(value)
            now = elapsed
        return "ok"

    @scorer(name="first", version="1")
    async def first(*_: Any) -> ScoreValue:
        nonlocal now
        if stage == "scorer":
            entries.append("first")
            now = elapsed
        return ScoreValue(1, passed=True)

    @scorer(name="second", version="1")
    async def second(*_: Any) -> ScoreValue:
        if stage == "scorer":
            entries.append("second")
        return ScoreValue(1, passed=True)

    cases = (
        [EvalCase(id="a", input="a"), EvalCase(id="b", input="b")]
        if stage == "task"
        else [EvalCase(id="a", input="a")]
    )
    result = await run_eval(
        EvalDefinition("dispatch", Dataset(cases=cases), task, [first, second]),
        concurrency=2,
        run_timeout_ms=50,
    )
    assert (
        entries
        == (["a", "b"] if stage == "task" else ["first", "second"])[: 1 if elapsed > 0.05 else 2]
    )
    assert result.summary.stopped_by == ("runTimeout" if elapsed > 0.05 else None)


@pytest.mark.parametrize("cause", ["deadline", "abort"])
@asynctest
async def test_custom_program_does_not_enter_after_a_queued_guard(
    cause: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = 0.0
    calls = 0
    queued = asyncio.Event()
    release = asyncio.Event()
    loop = asyncio.get_running_loop()
    stop: asyncio.Future[tuple[str, str, float]] = loop.create_future()
    create_task = asyncio.create_task
    monkeypatch.setattr(_trial, "time", SimpleNamespace(perf_counter=lambda: now))

    def delayed(work: Coroutine[Any, Any, Executed]) -> asyncio.Task[Executed]:
        async def enter() -> Executed:
            nonlocal now
            queued.set()
            await release.wait()
            now = 0.051 if cause == "deadline" else 0.001
            if cause == "abort":
                stop.set_result(("AbortError", "queued guard fired", 0.0))
            return await work

        return create_task(enter())

    class Program:
        async def execute(self, _ctx: Any) -> Executed:
            nonlocal calls
            calls += 1
            return Executed(())

        def input_hash(self) -> None:
            return None

    monkeypatch.setattr(asyncio, "create_task", delayed)
    bus = EventBus("queued program", [])
    pending = loop.create_task(
        run_trial(
            case_id="a",
            program=Program(),
            trial=1,
            timeout_ms=50,
            bus=bus,
            stop=stop if cause == "abort" else None,
            origin=0,
        )
    )
    try:
        await queued.wait()
        release.set()
        result = await pending
    finally:
        await bus.close()
    assert calls == 0
    assert isinstance(result, TrialResult)
    assert result.outcome == "error"
    assert result.error is not None
    assert result.error.name == ("TimeoutError" if cause == "deadline" else "AbortError")
