"""Suite closing owns scheduled tests and an already in-flight run start."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from python.core.tests.support import MemoryReporter, asynctest
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    Event,
    Reporter,
    ScoreValue,
    rate,
    scorer,
)
from trialkit.core import adapter as adapter_module
from trialkit.core._run import begin_run
from trialkit.core.adapter import (
    CaseMarks,
    EvalTestContext,
    TestReport,
    create_eval_suite,
    create_suite,
    eval_settings,
)


def declare(
    form: str, kind: str, reporter: Reporter
) -> tuple[Callable[[], Awaitable[TestReport]], Callable[[], Awaitable[list[str]]], list[str]]:
    calls: list[str] = []

    async def task(_: str) -> str:
        calls.append("task")
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    checks = [rate("all").at_least(1)]
    invoke: Callable[[], Awaitable[TestReport]]
    if form == "definition":
        suite = create_suite(
            EvalDefinition(
                "closing",
                Dataset(cases=[EvalCase(id="a", input="a")]),
                task,
                [passing],
                checks=checks,
            ),
            reporters=[reporter],
        )
        invoke = suite.tests[0 if kind == "case" else 1].run
        return invoke, suite.close, calls

    body_suite = create_eval_suite(
        eval_settings("closing", task=task, checks=checks, reporters=[reporter]),
        [("a", CaseMarks())],
    )
    if kind == "checks":
        assert body_suite.checks is not None
        return body_suite.checks.run, body_suite.close, calls

    async def body(_: EvalTestContext) -> None:
        calls.append("body")

    async def run_body() -> TestReport:
        return await body_suite.cases[0].run(body)

    return run_body, body_suite.close, calls


@pytest.mark.parametrize("form", ["definition", "body"])
@pytest.mark.parametrize("kind", ["case", "checks"])
@asynctest
async def test_scheduled_test_does_not_open_a_run_after_close(form: str, kind: str) -> None:
    reporter = MemoryReporter()
    invoke, close, calls = declare(form, kind, reporter)
    scheduled = asyncio.ensure_future(invoke())
    try:
        assert await close() == []
        assert (await scheduled).status == "skip"
        assert reporter.events == []
        assert calls == []
    finally:
        await asyncio.gather(scheduled, return_exceptions=True)
        await close()


@pytest.mark.parametrize("form", ["definition", "body"])
@pytest.mark.parametrize("kind", ["case", "checks"])
@asynctest
async def test_close_joins_inflight_start_and_reporter_finish(
    form: str, kind: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    starting = asyncio.Event()
    allow_start = asyncio.Event()
    reporter_closing = asyncio.Event()
    allow_reporter_close = asyncio.Event()
    reporter_finished = asyncio.Event()

    async def held_start(*args: Any, **kwargs: Any) -> Any:
        starting.set()
        await allow_start.wait()
        return await begin_run(*args, **kwargs)

    class HeldReporter:
        def __init__(self) -> None:
            self.events: list[Event] = []

        async def on_event(self, event: Event) -> None:
            self.events.append(event)

        async def close(self) -> None:
            reporter_closing.set()
            await allow_reporter_close.wait()
            reporter_finished.set()
            raise ValueError("close failed")

    monkeypatch.setattr(adapter_module, "begin_run", held_start)
    reporter = HeldReporter()
    invoke, close, calls = declare(form, kind, reporter)
    scheduled = asyncio.ensure_future(invoke())
    await starting.wait()
    closing = asyncio.ensure_future(close())
    # The close callback starts before this release callback. No elapsed time or sleep is needed.
    asyncio.get_running_loop().call_soon(allow_start.set)
    try:
        await reporter_closing.wait()
        assert not closing.done()
        allow_reporter_close.set()
        problems = await closing
        assert reporter_finished.is_set()
        assert problems == ["reporter error: ValueError: close failed"]
        assert (await scheduled).status == "skip"
        assert calls == []
        assert reporter.events[-1]["type"] == "RunCompleted"
    finally:
        allow_start.set()
        allow_reporter_close.set()
        await asyncio.gather(scheduled, closing, return_exceptions=True)
