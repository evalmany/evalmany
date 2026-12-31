"""Suite closing owns scheduled tests and an already in-flight run start."""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Awaitable, Callable, Sequence
from typing import Any

import pytest

from evalmany.core import (
    CaseResult,
    Dataset,
    EvalCase,
    EvalDefinition,
    Event,
    InfrastructureError,
    Reporter,
    ScoreValue,
    SetCheck,
    rate,
    scorer,
)
from evalmany.core import adapter as adapter_module
from evalmany.core._run import begin_run
from evalmany.core.adapter import (
    CaseMarks,
    EvalTestContext,
    SuiteTest,
    TestReport,
    create_eval_suite,
    create_suite,
    eval_settings,
)
from python.core.tests.support import SPEC, MemoryReporter, asynctest

_CLOSE = json.loads((SPEC / "fixtures/suite-close.json").read_text("utf-8"))


def declare(
    form: str, reporter: Reporter, *, fail_check: bool = False
) -> tuple[
    Callable[[], Awaitable[TestReport]],
    SuiteTest,
    Callable[[], Awaitable[list[str]]],
    list[str],
]:
    calls: list[str] = []

    async def task(_: str) -> str:
        calls.append("task")
        return "ok"

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    class Floor:
        name = "floor"

        def evaluate(self, _results: Sequence[CaseResult]) -> ScoreValue:
            return ScoreValue(0, passed=False, reason="below threshold")

    checks: list[SetCheck] = [Floor() if fail_check else rate("all").at_least(1)]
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
        return suite.tests[0].run, suite.tests[1], suite.close, calls

    body_suite = create_eval_suite(
        eval_settings("closing", task=task, checks=checks, reporters=[reporter]),
        [("a", CaseMarks())],
    )
    assert body_suite.checks is not None

    async def body(_: EvalTestContext) -> None:
        calls.append("body")

    async def run_body() -> TestReport:
        return await body_suite.cases[0].run(body)

    return run_body, body_suite.checks, body_suite.close, calls


@pytest.mark.parametrize("form", ["definition", "body"])
@pytest.mark.parametrize("kind", ["case", "checks"])
@asynctest
async def test_scheduled_test_does_not_open_a_run_after_close(form: str, kind: str) -> None:
    reporter = MemoryReporter()
    run_case, checks, close, calls = declare(form, reporter)
    invoke = run_case if kind == "case" else checks.run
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
    run_case, checks, close, calls = declare(form, reporter)
    invoke = run_case if kind == "case" else checks.run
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


@pytest.mark.parametrize("outcome", _CLOSE["lookAhead"]["outcomes"])
@pytest.mark.parametrize("reported", [False, True])
@asynctest
async def test_close_reports_a_completed_look_ahead_failure_only_once(
    outcome: str, *, reported: bool
) -> None:
    first, second = _CLOSE["caseIds"]
    reason = _CLOSE["lookAhead"]["reason"]
    completed: asyncio.Future[str] = asyncio.get_running_loop().create_future()

    async def task(value: str) -> str:
        if outcome == "error" and value == second:
            raise ConnectionError(reason)
        return value

    @scorer(name="one case fails", version="1")
    def classify(_case: EvalCase[str, str], output: str, *_: Any) -> ScoreValue:
        passed = output == first
        return ScoreValue(float(passed), passed=passed, reason=None if passed else reason)

    class Recorder:
        async def on_event(self, event: Event) -> None:
            if event["type"] == "CaseCompleted" and event["caseId"] == second:
                completed.set_result(event["outcome"])

    suite = create_suite(
        EvalDefinition(
            "completed look-ahead",
            Dataset(cases=[EvalCase(id, id) for id in (first, second)]),
            task,
            [classify],
        ),
        concurrency=2,
        reporters=[Recorder()],
    )
    assert (await suite.tests[0].run()).status == "pass"
    assert await completed == outcome
    if reported:
        with pytest.raises(AssertionError if outcome == "fail" else InfrastructureError):
            await suite.tests[1].run()
        assert await suite.close() == []
    else:
        (failure,) = await suite.close()
        assert failure.startswith(f"{second}: ")
        assert reason in failure
        assert (await suite.tests[1].run()).status == "skip"


@pytest.mark.parametrize("concurrency", [1, 2])
@asynctest
async def test_close_does_not_raise_a_native_failure_already_delivered(concurrency: int) -> None:
    failure = pytest.fail.Exception("native filter failed")
    calls: list[str] = []

    def pick(_: EvalCase[str, str]) -> bool:
        raise failure

    async def task(value: str) -> str:
        calls.append(value)
        return value

    @scorer(name="unreachable", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    class Recorder(MemoryReporter):
        def close(self) -> None:
            raise RuntimeError("reporter close failed")

    recorder = Recorder()
    suite = create_suite(
        EvalDefinition("native failure", Dataset(cases=[EvalCase("a", "a")]), task, [passing]),
        concurrency=concurrency,
        filter=pick,
        reporters=[recorder],
    )
    with pytest.raises(pytest.fail.Exception) as caught:
        await suite.tests[0].run()
    assert caught.value is failure
    assert await suite.close() == [
        "reporter error: RuntimeError: reporter close failed",
        "run stopped early by error: not every case ran to a verdict",
    ]
    assert recorder.events[-1]["summary"]["stoppedBy"] == "error"
    assert calls == []


class _InvalidClose:
    close = False

    def on_event(self, _event: Event) -> None:
        pass


@pytest.mark.parametrize(
    ("reporter", "method"), [(object(), "on_event"), (_InvalidClose(), "close")]
)
def test_new_session_rejects_an_invalid_reporter_synchronously(reporter: Any, method: str) -> None:
    calls: list[str] = []

    def task(value: str) -> str:
        calls.append(value)
        return value

    @scorer(name="pass", version="1")
    def passing(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True)

    definition = EvalDefinition(
        "appended reporter", Dataset(cases=[EvalCase("a", "a")]), task, [passing]
    )
    before = MemoryReporter()
    suite = create_suite(definition, reporters=[before])
    with pytest.raises(TypeError, match=re.escape(f"reporters[1].{method} must be a function")):
        suite.new_session(reporter)
    assert calls == []
    assert before.events == []


@pytest.mark.parametrize("form", ["definition", "body"])
@pytest.mark.parametrize("interrupt", ["cancel", "settled", "close", "none"])
@asynctest
async def test_only_a_delivered_failure_belongs_to_the_test(form: str, interrupt: str) -> None:
    seen = asyncio.Event()
    release = asyncio.Event()

    class HeldReporter:
        def __init__(self) -> None:
            self.events: list[Event] = []

        async def on_event(self, event: Event) -> None:
            self.events.append(event)
            if event["type"] == "CheckCompleted":
                seen.set()
                await release.wait()

    reporter = HeldReporter()
    run_case, checks, close, _ = declare(form, reporter, fail_check=True)
    assert (await run_case()).status == "pass"
    if interrupt == "settled":
        execute = checks._once._function

        async def cancel_after_settling() -> TestReport:
            try:
                return await execute()
            finally:
                # Cancel before the child schedules waking the test that awaits it.
                asyncio.get_running_loop().call_soon(waiter.cancel, "checks waiter interrupted")

        checks._once._function = cancel_after_settling
    waiter = asyncio.create_task(checks.run())
    try:
        await seen.wait()
        if interrupt in ("cancel", "settled"):
            if interrupt == "cancel":
                waiter.cancel("checks waiter interrupted")
            else:
                release.set()
            with pytest.raises(asyncio.CancelledError, match="checks waiter interrupted"):
                await waiter
            release.set()
            problems = await close()
        elif interrupt == "close":
            closing = asyncio.ensure_future(close())
            asyncio.get_running_loop().call_soon(release.set)
            problems = await closing
            assert (await waiter).status == "skip"
        else:
            release.set()
            with pytest.raises(AssertionError, match="floor: fail") as failure:
                await waiter
            problems = await close()
            with pytest.raises(AssertionError) as replay:
                await checks.run()
            assert replay.value is failure.value
        assert problems == ([] if interrupt == "none" else ["✗ floor: fail — below threshold"])
        assert [event["type"] for event in reporter.events].count("RunCompleted") == 1
    finally:
        release.set()
        await asyncio.gather(waiter, return_exceptions=True)
        await close()
