"""A run that checked nothing, or only some of its cases, is not `ok`; a failed reporter.

The scenarios in `spec/fixtures/scenarios` pin `ok` for both languages (`all-skipped`, `task-skip`,
`partial-checks-skip`). These tests read it through `run_eval`, as a script does when it decides
its exit status from `result.summary.ok`.
"""

from __future__ import annotations

import asyncio
import contextlib
import linecache
import subprocess
import sys
import textwrap
import threading
from typing import Any

import pytest

from python.core.tests.support import MemoryReporter, asynctest, read_spec
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    rate,
    run_eval,
    scorer,
)
from trialkit.core._errors import to_error_info
from trialkit.core._events import EventBus
from trialkit.core.adapter import start_run


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed)


async def task(text: str, ctx: TrialContext) -> str:
    """The input `skip` calls `ctx.skip`. Any other input is the output."""
    if text == "skip":
        ctx.skip("no API key")
    return text


def define(*cases: EvalCase[str, str], **fields: Any) -> EvalDefinition[str, str, str]:
    return EvalDefinition(
        name="gates",
        dataset=Dataset(id="gates", cases=list(cases)),
        task=task,
        scorers=[exact],
        **fields,
    )


def case(case_id: str, text: str = "x", **fields: Any) -> EvalCase[str, str]:
    return EvalCase(id=case_id, input=text, expected=text, **fields)


class TestOk:
    @asynctest
    async def test_is_false_when_every_case_skipped_by_a_mark_a_filter_or_the_task(self) -> None:
        marked = define(case("a", skip="later"), case("b", skip="later"))
        filtered = define(case("a"), case("b"))
        skipping = define(case("a", "skip"), case("b", "skip"))

        results = [
            await run_eval(marked),
            await run_eval(filtered, filter=lambda c: False),
            await run_eval(skipping),
        ]

        assert [result.summary.ok for result in results] == [False, False, False]
        assert [result.summary.cases["skip"] for result in results] == [2, 2, 2]

    @asynctest
    async def test_is_false_when_a_case_skipped_while_it_ran_and_a_set_check_skipped(self) -> None:
        definition = define(case("a"), case("b", "skip"), checks=[rate("all pass").at_least(1)])

        result = await run_eval(definition)

        assert [check.outcome for check in result.checks] == ["skip"]
        assert result.summary.ok is False

    @asynctest
    async def test_is_true_when_the_skipped_case_has_a_mark_and_the_checks_cover_the_others(
        self,
    ) -> None:
        definition = define(
            case("a"), case("b", skip="not ready"), checks=[rate("all pass").at_least(1)]
        )

        result = await run_eval(definition)

        assert [check.outcome for check in result.checks] == ["pass"]
        assert result.summary.ok is True

    @asynctest
    async def test_is_true_when_one_case_skipped_and_no_set_check_skipped(self) -> None:
        result = await run_eval(define(case("a"), case("b", "skip")))

        assert result.summary.ok is True

    @asynctest
    async def test_counts_xfail_and_xpass_as_a_verdict(self) -> None:
        result = await run_eval(define(case("a", xfail="bug 7"), case("b", "skip")))

        assert result.summary.ok is True

    @asynctest
    async def test_an_empty_incremental_finish_is_not_ok_and_closes_reporters(self) -> None:
        class ClosingReporter(MemoryReporter):
            def __init__(self) -> None:
                super().__init__()
                self.closed = 0

            def close(self) -> None:
                self.closed += 1

        reporter = ClosingReporter()
        run = await start_run(define(case("a")), reporters=[reporter])
        result = await run.finish()

        assert result.cases == ()
        assert result.checks == ()
        assert result.summary.cases == {
            "pass": 0,
            "fail": 0,
            "error": 0,
            "skip": 0,
            "xfail": 0,
            "xpass": 0,
        }
        assert result.summary.ok is False
        assert result.summary.stopped_by is None
        assert reporter.types() == ["RunStarted", "RunCompleted"]
        assert reporter.events[-1]["summary"]["ok"] is False
        assert reporter.events[-1]["summary"]["cases"] == result.summary.cases
        assert await run.finish() == result
        assert reporter.closed == 1

    @asynctest
    async def test_only_set_checks_with_no_case_verdict_is_not_ok(self) -> None:
        run = await start_run(define(case("a"), checks=[rate("all").at_least(1)]))
        result = await run.finish()

        assert result.cases == ()
        assert [(check.name, check.outcome, check.reason) for check in result.checks] == [
            ("all", "skip", "partial: 0 of 1 cases ran")
        ]
        assert result.summary.cases["pass"] == 0
        assert result.summary.checks["skip"] == 1
        assert result.summary.ok is False

    @asynctest
    async def test_a_selected_passing_case_is_ok_even_with_a_partial_check(self) -> None:
        definition = define(case("a"), case("b"), checks=[rate("all").at_least(1)])
        run = await start_run(definition)
        assert (await run.run_case(definition.dataset.cases[0])).outcome == "pass"
        result = await run.finish()

        assert [case.case_id for case in result.cases] == ["a"]
        assert [(check.outcome, check.reason) for check in result.checks] == [
            ("skip", "partial: 1 of 2 cases ran")
        ]
        assert result.summary.cases["pass"] == 1
        assert result.summary.ok is True
        assert result.summary.stopped_by is None

    @asynctest
    async def test_only_a_declared_skip_is_not_ok(self) -> None:
        definition = define(case("a", skip="later"))
        run = await start_run(definition)
        assert (await run.run_case(definition.dataset.cases[0])).outcome == "skip"
        result = await run.finish()

        assert result.summary.cases["skip"] == 1
        assert result.summary.ok is False


class TestAReporterThatFailed:
    class Failing:
        """A reporter that raises at the first trial, and keeps what it was given."""

        def __init__(self) -> None:
            self.events: list[str] = []
            self.closed = 0

        def on_event(self, event: Any) -> None:
            self.events.append(event["type"])
            if event["type"] == "TrialStarted":
                raise OSError("disk full")

        def close(self) -> None:
            self.closed += 1

    @asynctest
    async def test_gets_no_event_after_the_one_that_it_raised_on_and_is_closed_once(self) -> None:
        failing, healthy = self.Failing(), MemoryReporter()

        result = await run_eval(define(case("a"), case("b")), reporters=[failing, healthy])

        assert failing.events == ["RunStarted", "CaseStarted", "TrialStarted"]
        assert failing.closed == 1
        assert [error.message for error in result.reporter_errors] == ["disk full"]
        # The other reporter and the outcomes do not notice.
        assert healthy.types()[-1] == "RunCompleted"
        assert healthy.types().count("CaseCompleted") == 2
        assert result.summary.ok is True


# The reporter blocks on `release` with no timer. The parent kills the process if `close` or the
# trial waits for that reporter instead of finishing while it is still blocked.
_BLOCKING_REPORTER = textwrap.dedent(
    """
    import asyncio
    import sys
    import threading

    from trialkit.core._events import EventBus

    where = sys.argv[1]
    release = threading.Event()
    settled = threading.Event()


    class Hung:
        def on_event(self, event):
            if where == "event":
                release.wait()
                settled.set()

        def close(self):
            if where == "close":
                release.wait()
                settled.set()


    class Healthy:
        def __init__(self):
            self.events = []
            self.closed = False

        async def on_event(self, event):
            self.events.append(event["type"])

        async def close(self):
            self.closed = True


    async def main():
        healthy = Healthy()
        bus = EventBus("test", [Hung(), healthy])
        bus.emit({"type": "RunCompleted", "summary": {}})
        try:
            errors = await bus.close(timeout_ms=20)
            assert not settled.is_set()
        finally:
            release.set()
        assert [(error.name, error.message) for error in errors] == [
            ("TimeoutError", "reporter did not settle within 20 ms")
        ]
        assert healthy.events == ["RunCompleted"]
        assert healthy.closed


    asyncio.run(main())
    """
)

_BLOCKED_TRIAL = textwrap.dedent(
    """
    import asyncio
    import threading

    from trialkit.core import (
        Dataset,
        EvalCase,
        EvalDefinition,
        ScoreValue,
        run_eval,
        scorer,
    )

    entered = threading.Event()
    trial_done = threading.Event()
    release = threading.Event()


    class Blocking:
        def on_event(self, event):
            if event["type"] == "RunStarted":
                entered.set()
                release.wait()


    @scorer(name="exact", version="1")
    def exact(case, output, ctx):
        passed = output == case.expected
        return ScoreValue(1.0 if passed else 0.0, passed)


    async def task(text, ctx):
        trial_done.set()
        return text


    async def watch():
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(None, entered.wait)
        await loop.run_in_executor(None, trial_done.wait)
        # The trial body has run. The reporter is still blocked on `release`.
        assert not release.is_set()
        release.set()


    async def main():
        definition = EvalDefinition(
            name="gates",
            dataset=Dataset(id="gates", cases=[EvalCase(id="a", input="x", expected="x")]),
            task=task,
            scorers=[exact],
        )
        result, _ = await asyncio.gather(
            run_eval(definition, reporters=[Blocking()], trial_timeout_ms=30_000),
            watch(),
        )
        assert result.cases[0].outcome == "pass"


    asyncio.run(main())
    """
)


class TestReporterIsolation:
    class Recording:
        def __init__(self) -> None:
            self.events: list[str] = []
            self.closed = False

        async def on_event(self, event: Any) -> None:
            self.events.append(event["type"])

        async def close(self) -> None:
            self.closed = True

    @pytest.mark.parametrize("where", ["event", "close"])
    @asynctest
    async def test_hung_reporter_is_bounded_and_does_not_stop_another(self, where: str) -> None:
        class Hung:
            async def on_event(self, event: Any) -> None:
                if where == "event":
                    await self.hang()

            async def close(self) -> None:
                if where == "close":
                    await self.hang()

            async def hang(self) -> None:
                while True:
                    try:
                        await asyncio.Event().wait()
                    except asyncio.CancelledError:
                        continue

        healthy = self.Recording()
        bus = EventBus("test", [Hung(), healthy])
        bus.emit({"type": "CaseStarted", "caseId": "a", "tags": []})
        bus.emit({"type": "RunCompleted", "summary": {}})

        # A short real timer exercises the bus's bound, not the production 120 s floor.
        errors = await bus.close(timeout_ms=20)

        message = read_spec("fixtures/reporter-close.json")["message"].replace("<boundMs>", "20")
        assert [(error.name, error.message) for error in errors] == [("TimeoutError", message)]
        assert healthy.events == ["CaseStarted", "RunCompleted"]
        assert healthy.closed

    @pytest.mark.parametrize("where", ["event", "close"])
    def test_blocking_sync_reporter_is_also_bounded(self, where: str) -> None:
        # The reporter blocks until the child releases it. 120 s kills a close that waits for the
        # reporter instead of returning while that reporter is still blocked.
        completed = subprocess.run(
            [sys.executable, "-c", _BLOCKING_REPORTER, where],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        assert completed.returncode == 0, completed.stdout + completed.stderr

    @asynctest
    async def test_cancelling_close_still_propagates(self) -> None:
        entered = asyncio.Event()

        class Waiting:
            async def on_event(self, event: Any) -> None:
                entered.set()
                await asyncio.Event().wait()

        bus = EventBus("test", [Waiting()])
        bus.emit({"type": "RunCompleted", "summary": {}})
        closing = asyncio.create_task(bus.close())
        await entered.wait()
        closing.cancel()
        with pytest.raises(asyncio.CancelledError):
            await closing
        await asyncio.sleep(0)

    @asynctest
    async def test_first_error_survives_a_timeout_while_formatting(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        started, release = threading.Event(), threading.Event()

        def blocked_lookup(filename: str | None = None) -> None:
            started.set()
            release.wait()

        monkeypatch.setattr(linecache, "checkcache", blocked_lookup)

        class Broken:
            async def on_event(self, event: Any) -> None:
                raise OSError("disk full")

        bus = EventBus("test", [Broken()])
        bus.emit({"type": "RunCompleted", "summary": {}})
        try:
            assert await asyncio.to_thread(started.wait, 10)
            # This real close timer expires while the reporter's traceback lookup is blocked.
            errors = await bus.close(timeout_ms=20)
        finally:
            release.set()

        assert [(error.name, error.message) for error in errors] == [("OSError", "disk full")]
        assert errors[0].stack is None

    @asynctest
    async def test_timeout_does_not_wait_for_blocked_error_formatting(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        import trialkit.core._events as events_module

        started, release = threading.Event(), threading.Event()
        original = to_error_info

        def blocked_formatter(error: BaseException) -> Any:
            started.set()
            release.wait()
            return original(error)

        monkeypatch.setattr(events_module, "to_error_info", blocked_formatter)

        class Hung:
            async def on_event(self, event: Any) -> None:
                await asyncio.Event().wait()

        healthy = self.Recording()
        bus = EventBus("test", [Hung(), healthy])
        bus.emit({"type": "RunCompleted", "summary": {}})
        closing = asyncio.create_task(bus.close(timeout_ms=20))
        try:
            # The close deadline is a real timer; the outer timer only protects the test itself.
            async with asyncio.timeout(10):
                while not closing.done() and not started.is_set():
                    await asyncio.sleep(0)
                waited_for_formatter = started.is_set() and not closing.done()
        finally:
            release.set()
        errors = await closing

        assert not waited_for_formatter
        assert [(error.name, error.message) for error in errors] == [
            ("TimeoutError", "reporter did not settle within 20 ms")
        ]
        assert healthy.events == ["RunCompleted"]
        assert healthy.closed

    @pytest.mark.parametrize("row", read_spec("fixtures/reporter-close.json")["rows"])
    @asynctest
    async def test_run_uses_the_greater_of_trial_timeout_and_floor(
        self, monkeypatch: pytest.MonkeyPatch, row: dict[str, Any]
    ) -> None:
        seen: list[int] = []
        original = EventBus.close

        async def close(bus: EventBus, timeout_ms: int = 120_000) -> tuple[Any, ...]:
            seen.append(timeout_ms)
            return await original(bus, timeout_ms)

        monkeypatch.setattr(EventBus, "close", close)
        run = await start_run(define(case("a")), trial_timeout_ms=row.get("trialTimeoutMs"))
        result = await run.finish()

        assert result.reporter_errors == ()
        assert seen == [row["boundMs"]]

    @pytest.mark.parametrize("where", ["event", "close"])
    @pytest.mark.parametrize("error_type", [asyncio.CancelledError, GeneratorExit])
    @asynctest
    async def test_reporter_base_exception_is_recorded(
        self, where: str, error_type: type[BaseException]
    ) -> None:
        class Broken:
            async def on_event(self, event: Any) -> None:
                if where == "event":
                    raise error_type("reporter")

            async def close(self) -> None:
                if where == "close":
                    raise error_type("reporter")

        healthy = MemoryReporter()
        result = await run_eval(define(case("a")), reporters=[Broken(), healthy])

        assert [error.name for error in result.reporter_errors] == [error_type.__name__]
        assert healthy.types()[-1] == "RunCompleted"
        assert result.cases[0].outcome == "pass"

    @pytest.mark.parametrize(
        "where", read_spec("fixtures/reporter-close.json")["selfCancellation"]["callbacks"]
    )
    @pytest.mark.parametrize(
        "settlement", read_spec("fixtures/reporter-close.json")["selfCancellation"]["settlement"]
    )
    @asynctest
    async def test_reporter_task_self_cancellation_is_recorded(
        self, where: str, settlement: str
    ) -> None:
        message = read_spec("fixtures/reporter-close.json")["selfCancellation"]["message"]
        events: list[str] = []
        closed = 0

        async def cancel_callback() -> None:
            task = asyncio.current_task()
            assert task is not None
            task.cancel(message)
            if settlement == "await":
                await asyncio.sleep(0)
            elif settlement == "catch":
                with contextlib.suppress(asyncio.CancelledError):
                    await asyncio.sleep(0)

        class Broken:
            async def on_event(self, event: Any) -> None:
                events.append(event["type"])
                if where == "event" or (where == "terminal" and event["type"] == "RunCompleted"):
                    await cancel_callback()

            async def close(self) -> None:
                nonlocal closed
                closed += 1
                if where == "close":
                    await cancel_callback()
                else:
                    raise OSError("secondary close failure")

        healthy = self.Recording()
        result = await run_eval(define(case("a")), reporters=[Broken(), healthy])

        assert [(error.name, error.message) for error in result.reporter_errors] == [
            ("CancelledError", message)
        ]
        assert closed == 1
        assert events == (["RunStarted"] if where == "event" else healthy.events)
        assert healthy.events[-1] == "RunCompleted"
        assert healthy.closed
        assert result.cases[0].outcome == "pass"

    @asynctest
    async def test_sync_reporter_cancelled_error_is_recorded(self) -> None:
        class Broken:
            def on_event(self, event: Any) -> None:
                raise asyncio.CancelledError("reporter cancelled")

        result = await run_eval(define(case("a")), reporters=[Broken()])

        assert [(error.name, error.message) for error in result.reporter_errors] == [
            ("CancelledError", "reporter cancelled")
        ]
        assert result.cases[0].outcome == "pass"

    def test_blocking_sync_reporter_does_not_block_a_trial(self) -> None:
        # The trial body must run while the reporter is still blocked. The child releases it
        # after that, and 120 s kills a run whose loop never reaches that release.
        completed = subprocess.run(
            [sys.executable, "-c", _BLOCKED_TRIAL],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
        assert completed.returncode == 0, completed.stdout + completed.stderr


class TestTheInputHashOfACaseThatNeverStarted:
    @pytest.mark.parametrize("how", ["a filter", "a skip mark"])
    @asynctest
    async def test_has_none_in_the_result_and_in_the_event(self, how: str) -> None:
        reporter = MemoryReporter()
        definition = define(
            case("a"), case("b", skip="later") if how == "a skip mark" else case("b")
        )
        options: dict[str, Any] = {}
        if how == "a filter":
            options["filter"] = lambda c: c.id == "a"

        result = await run_eval(definition, reporters=[reporter], **options)

        hashes = {r.case_id: r.input_hash for r in result.cases}
        assert hashes["a"] is not None
        assert hashes["b"] is None
        completed = {e["caseId"]: e for e in reporter.events if e["type"] == "CaseCompleted"}
        assert "inputHash" in completed["a"]
        assert "inputHash" not in completed["b"]
