"""Cancellation cleanup, adapter boundaries and event-order race regressions."""

from __future__ import annotations

import asyncio
import subprocess
import sys
import textwrap
import threading
import time
from collections.abc import Callable
from typing import Any, cast

import pytest

from evalmany.core import EvalCase, Event, TrialContext, run_eval
from evalmany.core import _events as events_module
from evalmany.core import _trial as trial_module
from evalmany.core import _util as util_module
from evalmany.core._events import EventBus
from evalmany.core.adapter import start_run
from python.core.tests.support import MemoryReporter, asynctest, single_case_eval


def hold_cleanup_deadlines(
    monkeypatch: pytest.MonkeyPatch,
) -> list[tuple[float, Callable[[], None]]]:
    loop = asyncio.get_running_loop()
    original = loop.call_later
    deadlines: list[tuple[float, Callable[[], None]]] = []

    def call_later(delay: float, callback: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        if callback.__name__ == "close_if_pending":
            deadlines.append((delay, callback))
            return None
        return original(delay, callback, *args, **kwargs)

    monkeypatch.setattr(loop, "call_later", call_later)
    return deadlines


async def until_set(event: asyncio.Event) -> None:
    """Waits for an event that a plain thread may set.

    `Event.set` from another thread does not wake a loop that sleeps, so `event.wait()` can wait
    for ever. This polls with a short real timer instead.
    """
    while not event.is_set():
        await asyncio.sleep(0.005)


def start_trial_timeout_after(monkeypatch: pytest.MonkeyPatch, entered: asyncio.Event) -> None:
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
            if timeout is not None:
                ready = asyncio.create_task(until_set(entered))
                try:
                    await asyncio.wait({ready, *tasks}, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    ready.cancel()
                    await asyncio.gather(ready, return_exceptions=True)
            return await asyncio.wait(tasks, timeout=timeout, return_when=return_when)

    monkeypatch.setattr(trial_module, "asyncio", TrialAsyncio())


@asynctest
async def test_a_clock_frozen_after_start_completes_the_trial_with_misuse(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    reporter = MemoryReporter()

    async def task(text: str) -> str:
        pytest.fail("the task must not start while the clock is frozen")

    run = await start_run(single_case_eval(task), reporters=[reporter])
    with monkeypatch.context() as patch:
        patch.setattr(time, "perf_counter", lambda: 0.0)
        result = await run.run_case(run.cases[0])
    summary = (await run.finish()).summary
    assert summary.stopped_by is None
    assert result.outcome == "error"
    assert result.trials[0].error_class == "misuse"
    trial, case = [
        event for event in reporter.events if event["type"] in ("TrialCompleted", "CaseCompleted")
    ]
    assert trial["type"] == "TrialCompleted"
    assert trial["outcome"] == "error"
    assert trial["errorClass"] == "misuse"
    assert case["type"] == "CaseCompleted"
    assert case["outcome"] == "error"


@asynctest
async def test_cancelled_per_call_client_finishes_three_turn_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workers: list[asyncio.Task[Any]] = []
    writers: list[asyncio.StreamWriter] = []
    peers: list[asyncio.Task[Any]] = []
    closed: list[int] = []
    turns: list[int] = []
    entered = asyncio.Event()
    deadlines = hold_cleanup_deadlines(monkeypatch)
    start_trial_timeout_after(monkeypatch, entered)

    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        peer = asyncio.current_task()
        assert peer is not None
        peers.append(peer)
        try:
            assert await reader.read() == b""
            closed.append(1)
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]

    class Client:
        async def __aenter__(self) -> Client:
            self.reader, self.writer = await asyncio.open_connection("127.0.0.1", port)
            writers.append(self.writer)
            return self

        async def __aexit__(self, *args: object) -> None:
            # Like an async HTTP client's nested aclose calls, cleanup suspends before closing
            # its transport. These loop turns must not be mistaken for ignored cancellation.
            for turn in range(3):
                await asyncio.sleep(0)
                turns.append(turn)
            self.writer.close()
            await self.writer.wait_closed()

    async def task(_: str) -> str:
        worker = asyncio.current_task()
        assert worker is not None
        workers.append(worker)
        async with Client() as client:
            entered.set()
            return (await client.reader.read()).decode()

    try:
        # The real trial timer initiates the cancellation whose cleanup is under test.
        result = await run_eval(single_case_eval(task), trial_timeout_ms=100)
        assert result.cases[0].outcome == "error"
        assert all(worker.done() for worker in workers)
        assert turns == [0, 1, 2]
        assert all(writer.is_closing() for writer in writers)
        await asyncio.gather(*peers)
        assert deadlines
        assert all(delay == 0.25 for delay, _ in deadlines)
        assert closed == [1]
    finally:
        for writer in writers:
            writer.close()
            await writer.wait_closed()
        await asyncio.gather(*peers)
        server.close()
        await server.wait_closed()


@pytest.mark.parametrize("cancellations", [1, 2])
@asynctest
async def test_caller_cancellation_waits_for_timed_out_task_cleanup(
    cancellations: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    entered = asyncio.Event()
    cleanup_started = asyncio.Event()
    cleanup_finished = asyncio.Event()
    release = asyncio.Event()
    deadlines = hold_cleanup_deadlines(monkeypatch)
    start_trial_timeout_after(monkeypatch, entered)

    async def task(_: str) -> str:
        try:
            entered.set()
            await asyncio.Event().wait()
        finally:
            cleanup_started.set()
            await release.wait()
            cleanup_finished.set()
        return "right"

    run = asyncio.create_task(run_eval(single_case_eval(task), trial_timeout_ms=20))
    try:
        await cleanup_started.wait()
        for _ in range(cancellations):
            run.cancel()
            await asyncio.sleep(0)
        assert not run.done()
        assert not cleanup_finished.is_set()
        assert deadlines
        assert all(delay == 0.25 for delay, _ in deadlines)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await run
        assert cleanup_finished.is_set()
        assert run.cancelled()
    finally:
        release.set()
        await asyncio.gather(run, return_exceptions=True)


@asynctest
async def test_cleanup_is_force_closed_at_the_controlled_grace_boundary(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    deadlines = hold_cleanup_deadlines(monkeypatch)
    entered = asyncio.Event()
    cleanup_started = asyncio.Event()
    cleanup_finished = asyncio.Event()

    async def work() -> None:
        try:
            entered.set()
            await asyncio.Event().wait()
        finally:
            cleanup_started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cleanup_finished.set()

    task = asyncio.create_task(work())
    await entered.wait()
    util_module._cancel_task(task)
    await cleanup_started.wait()
    assert len(deadlines) == 1
    delay, expire = deadlines[0]
    assert delay == 0.25
    assert not task.done()
    assert not cleanup_finished.is_set()
    expire()
    await asyncio.gather(task, return_exceptions=True)
    assert cleanup_finished.is_set()


@pytest.mark.parametrize("source", ["task", "scorer"])
def test_fresh_run_loop_finishes_cancelled_client_cleanup_without_resource_warnings(
    source: str,
) -> None:
    code = textwrap.dedent(
        """
        import asyncio
        import gc
        import sys
        import warnings
        from evalmany.core import Dataset, EvalCase, EvalDefinition, ScoreValue, run_eval, scorer

        closed = []

        async def handle(reader, writer):
            try:
                await reader.read()
            finally:
                writer.close()
                await writer.wait_closed()

        async def main():
            # -X dev also logs any callback slower than 0.1 s. That timing log depends on machine
            # load and is not a resource warning, so turn it off; the stderr check stays strict.
            asyncio.get_running_loop().slow_callback_duration = 3600
            server = await asyncio.start_server(handle, '127.0.0.1', 0)
            port = server.sockets[0].getsockname()[1]

            async def use_client():
                reader, writer = await asyncio.open_connection('127.0.0.1', port)
                try:
                    await reader.read()
                finally:
                    for _ in range(6):
                        await asyncio.sleep(0)
                    writer.close()
                    await writer.wait_closed()
                    closed.append(True)

            async def task(value):
                if sys.argv[1] == 'task':
                    await use_client()
                return value

            @scorer(name='client', version='1')
            async def score(case, output, ctx):
                if sys.argv[1] == 'scorer':
                    await use_client()
                return ScoreValue(1, True)

            definition = EvalDefinition(
                name='cleanup', dataset=Dataset(cases=[EvalCase('one', 'right')]),
                task=task, scorers=[score],
            )
            try:
                return await run_eval(definition, trial_timeout_ms=200)
            finally:
                server.close()

        with warnings.catch_warnings(record=True) as seen:
            warnings.simplefilter('always', ResourceWarning)
            result = asyncio.run(main())
            gc.collect()
        assert result.cases[0].outcome == 'error'
        assert closed == [True], closed
        assert not seen, [str(warning.message) for warning in seen]
        print('closed')
        """
    )
    # A real timeout initiates cleanup. No caller-side await rescues it before loop shutdown.
    result = subprocess.run(
        [sys.executable, "-X", "dev", "-c", code, source],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "closed"
    assert result.stderr == ""


@pytest.mark.parametrize("kind", ["plain", "async"])
def test_hung_reporter_shutdown_has_no_unhandled_errors(kind: str) -> None:
    code = textwrap.dedent(
        """
        import asyncio
        import sys
        import threading
        from evalmany.core._events import EventBus

        class Plain:
            def on_event(self, event):
                threading.Event().wait()

        class Async:
            async def on_event(self, event):
                await asyncio.Event().wait()

        async def main():
            reporter = Plain() if sys.argv[1] == 'plain' else Async()
            bus = EventBus('run', [reporter])
            for i in range(100):
                bus.emit({'type': 'CaseStarted', 'caseId': str(i), 'tags': []})
            errors = await bus.close(20)
            assert len(errors) == 1 and errors[0].name == 'TimeoutError'
            print('finished')

        asyncio.run(main())
        """
    )
    # A real reporter deadline, and a subprocess so asyncio.run's shutdown is observable.
    result = subprocess.run(
        [sys.executable, "-c", code, kind],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == "finished"
    assert result.stderr == ""


@asynctest
async def test_run_refuses_a_case_outside_its_dataset_without_recording_it() -> None:
    reporter = MemoryReporter()
    definition = single_case_eval(lambda _: "right")
    run = await start_run(definition, reporters=[reporter])
    try:
        with pytest.raises(RuntimeError, match=r"ghost.*not in the dataset"):
            await run.run_case(EvalCase(id="ghost", input="right"))
        assert (await run.run_case(definition.dataset.cases[0])).outcome == "pass"
    finally:
        result = await run.finish()
    assert [case.case_id for case in result.cases] == ["only"]
    assert all(event.get("caseId") != "ghost" for event in reporter.events)


@asynctest
async def test_cancelling_one_finish_caller_does_not_cancel_the_run_finish() -> None:
    entered = asyncio.Event()
    release = asyncio.Event()
    closed: list[int] = []

    class Reporter:
        async def on_event(self, event: Event) -> None:
            pass

        async def close(self) -> None:
            entered.set()
            await release.wait()
            closed.append(1)

    definition = single_case_eval(lambda _: "right")
    run = await start_run(definition, reporters=[Reporter()])
    await run.run_case(definition.dataset.cases[0])
    first = asyncio.create_task(run.finish())
    await entered.wait()
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    release.set()
    result = await run.finish()
    assert result.summary.ok
    assert await run.finish() == result
    assert closed == [1]


def test_attachment_delivery_holds_the_trial_end_lock() -> None:
    def exercise(context_type: type[TrialContext]) -> tuple[list[bool], list[str]]:
        lock = threading.Lock()
        reached = threading.Event()
        held: list[bool] = []
        order: list[str] = []

        class ObservedLock:
            def __enter__(self) -> None:
                if threading.current_thread() is thread:
                    # This is the acquisition attempt itself, not a guess from thread scheduling.
                    held.append(lock.locked())
                    reached.set()
                lock.acquire()

            def __exit__(self, *_args: object) -> None:
                lock.release()

        def end() -> None:
            try:
                ctx._end()
                order.append("end")
            finally:
                reached.set()

        def sink(name: str, value: Any) -> None:
            thread.start()
            # This bounds a deadlocked test, not the speed of the lock operation.
            assert reached.wait(30)
            order.append("delivery")

        ctx = context_type("case", 1, sink)
        ctx._lock = cast(Any, ObservedLock())
        thread = threading.Thread(target=end, daemon=True)
        try:
            ctx.attach("a", 1)
        finally:
            if thread.ident is not None:
                thread.join(30)
        assert not thread.is_alive()
        return held, order

    assert exercise(TrialContext) == ([True], ["delivery", "end"])

    class UnlockedEnd(TrialContext):
        def _end(self) -> None:
            self._ended = True

    # Removing the end lock must break the ordering proof without depending on a sleep.
    assert exercise(UnlockedEnd) != ([True], ["delivery", "end"])


@asynctest
async def test_event_losing_the_race_with_run_completed_is_dropped(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    reporter = MemoryReporter()
    bus = EventBus("run", [reporter])
    real_now = events_module._now
    fired: list[int] = []

    def racing_now(origin: float | None = None) -> str:
        if not fired:
            fired.append(1)
            bus.emit({"type": "RunCompleted", "summary": {}})
        return real_now(origin)

    # This reporter only collects types: the race needs no complete run summary.
    async def collect(event: Event) -> None:
        reporter.events.append(dict(event))

    monkeypatch.setattr(reporter, "on_event", collect)
    monkeypatch.setattr(events_module, "_now", racing_now)
    bus.emit({"type": "CaseStarted", "caseId": "late", "tags": []})
    await bus.close()
    assert reporter.types() == ["RunCompleted"]


@asynctest
async def test_sync_reporters_receive_each_event_in_list_order(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    entered = threading.Event()
    release = threading.Event()
    second_delivered = threading.Event()
    seen: list[str] = []
    first_queue: object | None = None
    call_in_worker = util_module._call_in_worker

    async def controlled_call(
        function: Callable[[], Any], submit: Callable[[Callable[[], None]], None]
    ) -> Any:
        def enqueue(work: Callable[[], None]) -> None:
            nonlocal first_queue
            submit(work)
            queue = getattr(submit, "__self__", submit)
            # Control only the schedule, with real workers and callbacks. A separate second
            # worker must finish before the first is released; a shared worker cannot overtake.
            if first_queue is None:
                first_queue = queue
                assert entered.wait(10)
            elif queue is not first_queue:
                assert second_delivered.wait(10)

        return await call_in_worker(function, enqueue)

    class First:
        def on_event(self, event: Event) -> None:
            entered.set()
            assert release.wait(10)
            seen.append("first")

    class Second:
        def on_event(self, event: Event) -> None:
            seen.append("second")
            second_delivered.set()

    monkeypatch.setattr(util_module, "_call_in_worker", controlled_call)
    bus = EventBus("run", [First(), Second()])
    bus.emit({"type": "CaseStarted", "caseId": "case", "tags": []})
    try:
        # Both deliveries get their first loop turn before the first callback is released.
        await asyncio.sleep(0)
    finally:
        release.set()
    assert await bus.close() == ()
    assert seen == ["first", "second"]


@asynctest
async def test_expired_queued_sync_reporter_does_not_run_after_the_worker_is_released() -> None:
    entered = threading.Event()
    release = threading.Event()
    threads: list[threading.Thread] = []
    seen: list[str] = []

    class First:
        def on_event(self, event: Event) -> None:
            threads.append(threading.current_thread())
            entered.set()
            release.wait(10)

    class Second:
        def on_event(self, event: Event) -> None:
            seen.append("second")

    bus = EventBus("run", [First(), Second()])
    bus.emit({"type": "RunCompleted", "summary": {}})
    try:
        assert await asyncio.to_thread(entered.wait, 10)
        # A real reporter deadline expires both callbacks while the shared worker is blocked.
        errors = await bus.close(timeout_ms=20)
    finally:
        release.set()
    await asyncio.to_thread(threads[0].join, 10)
    assert not threads[0].is_alive()
    assert [error.name for error in errors] == ["TimeoutError", "TimeoutError"]
    assert seen == []


@asynctest
async def test_sync_reporters_share_one_daemon_thread_for_events_and_close() -> None:
    threads: list[threading.Thread] = []
    seen: list[str] = []

    class Reporter:
        def __init__(self, name: str) -> None:
            self.name = name

        def on_event(self, event: Event) -> None:
            threads.append(threading.current_thread())
            name = event["caseId"] if event["type"] == "CaseStarted" else event["type"]
            seen.append(f"{self.name}:{name}")

        def close(self) -> None:
            threads.append(threading.current_thread())
            seen.append(f"{self.name}:closed")

    bus = EventBus("run", [Reporter("first"), Reporter("second")])
    for index in range(20):
        bus.emit({"type": "CaseStarted", "caseId": str(index), "tags": []})
    assert await bus.close() == ()
    assert seen == [
        *(f"{name}:{index}" for index in range(20) for name in ("first", "second")),
        "first:closed",
        "second:closed",
    ]
    assert len(set(threads)) == 1
    assert threads[0].daemon


@asynctest
async def test_frozen_monotonic_clock_is_refused_before_a_run_starts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    definition = single_case_eval(lambda _: "right")
    with monkeypatch.context() as patch:
        patch.setattr(time, "monotonic", lambda: 1.0)
        with pytest.raises(TypeError, match=r"clock|timer") as caught:
            await start_run(definition, trial_timeout_ms=20)
    from evalmany.core._errors import error_class

    assert error_class(caught.value) == "error"
