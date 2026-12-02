"""One request budget includes executor queue time, token lookup and transport."""

from __future__ import annotations

import asyncio
import gc
import weakref
from collections.abc import Awaitable, Callable, Coroutine, Generator
from concurrent.futures import Executor, ThreadPoolExecutor
from threading import Event
from typing import Any, Never

import pytest
from mlflow_support import HOST, asynctest

from trialkit.core import InfrastructureError
from trialkit.report_mlflow import HttpRequest, HttpResponse, load_prompt
from trialkit.report_mlflow import _api as api_module


@pytest.mark.parametrize("asynchronous", [False, True])
def test_debug_task_logs_do_not_include_the_bearer(
    caplog: pytest.LogCaptureFixture, *, asynchronous: bool
) -> None:
    bearer = "debug-only-bearer-sentinel"

    async def run() -> None:
        asyncio.get_running_loop().slow_callback_duration = 0

        def token() -> str:
            return bearer

        async def async_token() -> str:
            return token()

        async def transport(request: HttpRequest) -> HttpResponse:
            assert request.headers["authorization"] == f"Bearer {bearer}"
            return HttpResponse(503, b"offline")

        with pytest.raises(InfrastructureError, match="returned 503: offline"):
            await load_prompt(
                host=HOST,
                name="one",
                version=1,
                token=async_token if asynchronous else token,
                transport=transport,
            )

    asyncio.run(run(), debug=True)
    assert any(log.name == "asyncio" and "Executing " in log.message for log in caplog.records)
    assert bearer not in caplog.text


@asynctest
async def test_timely_reply_survives_a_timer_wakeup_before_the_exchange_handoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    loop = asyncio.get_running_loop()
    clock = 0.0
    wake_waiter: Callable[[], None] | None = None
    call_later = loop.call_later

    def capture_timer(
        delay: float, callback: Callable[..., None], *args: object
    ) -> asyncio.TimerHandle:
        nonlocal wake_waiter

        def wake() -> None:
            callback(*args)

        wake_waiter = wake
        return call_later(delay, callback, *args)

    def cross_deadline() -> None:
        nonlocal clock
        clock = 0.101

    async def transport(_: HttpRequest) -> HttpResponse:
        nonlocal clock
        clock = 0.099
        assert wake_waiter is not None
        # Wake the caller before the exchange resumes, but advance time after the reply.
        loop.call_soon(cross_deadline)
        wake_waiter()
        return HttpResponse(503, b"timely reply")

    monkeypatch.setattr(loop, "time", lambda: clock)
    monkeypatch.setattr(loop, "call_later", capture_timer)
    with pytest.raises(InfrastructureError, match="returned 503: timely reply"):
        await load_prompt(
            host=HOST, name="one", version=1, transport=transport, request_timeout_ms=100
        )


@asynctest
@pytest.mark.parametrize("reply_at", [0.099, 0.100, 0.101], ids=["before", "at", "after"])
async def test_sync_transport_uses_completion_time_before_executor_handoff(
    monkeypatch: pytest.MonkeyPatch, reply_at: float
) -> None:
    loop = asyncio.get_running_loop()
    submit = loop.run_in_executor
    elapsed = 0.0

    def delay_handoff(
        executor: Executor | None, callback: Callable[[], object]
    ) -> asyncio.Future[object]:
        handoff: asyncio.Future[object] = loop.create_future()

        def deliver(result: object) -> None:
            if not handoff.done():
                handoff.set_result(result)

        def worker_finished(worker: asyncio.Future[object]) -> None:
            nonlocal elapsed
            elapsed = 0.102
            # Give the request timer a turn before the exchange can resume from its worker.
            loop.call_soon(loop.call_soon, deliver, worker.result())

        submit(executor, callback).add_done_callback(worker_finished)
        return handoff

    def transport(_: HttpRequest) -> HttpResponse:
        nonlocal elapsed
        elapsed = reply_at
        return HttpResponse(503, b"reply from worker")

    monkeypatch.setattr(loop, "time", lambda: elapsed)
    monkeypatch.setattr(loop, "run_in_executor", delay_handoff)
    expected = "returned 503: reply from worker" if reply_at < 0.1 else "no reply within 100 ms"
    with pytest.raises(InfrastructureError, match=expected):
        await load_prompt(
            host=HOST, name="one", version=1, transport=transport, request_timeout_ms=100
        )
    assert elapsed == 0.102


@asynctest
@pytest.mark.parametrize("queued", ["provider", "transport"])
@pytest.mark.parametrize("early", [False, True], ids=["on time", "early timer"])
async def test_request_deadline_releases_the_caller_while_the_worker_is_busy(
    monkeypatch: pytest.MonkeyPatch, queued: str, *, early: bool
) -> None:
    loop = asyncio.get_running_loop()
    loop.set_default_executor(ThreadPoolExecutor(max_workers=1))
    release = Event()
    submitted = asyncio.Event()
    busy = loop.run_in_executor(None, release.wait)
    submit = loop.run_in_executor
    elapsed = 0.0
    started: list[str] = []

    def track_submission(
        executor: Executor | None, callback: Callable[[], object]
    ) -> asyncio.Future[object]:
        result = submit(executor, callback)
        submitted.set()
        return result

    monkeypatch.setattr(loop, "time", lambda: elapsed)
    monkeypatch.setattr(loop, "_clock_resolution", 0.125 if early else 0.001)
    monkeypatch.setattr(loop, "run_in_executor", track_submission)

    def token() -> str:
        started.append("provider")
        return "private-probe"

    def transport(request: HttpRequest) -> HttpResponse:
        started.append("transport")
        return HttpResponse(503, b"unexpected transport")

    request = asyncio.create_task(
        load_prompt(
            host=HOST,
            name="one",
            version=1,
            request_timeout_ms=100,
            token=token if queued == "provider" else "private-probe",
            transport=transport,
        )
    )
    try:
        await submitted.wait()
        if early:
            for _ in range(16):
                await asyncio.sleep(0)
            assert not request.done(), "an early timer must not expire the request"
        elapsed = 0.101
        for _ in range(16):
            await asyncio.sleep(0)
        assert request.done(), "caller must leave before the executor is free"
        with pytest.raises(InfrastructureError, match="no reply within 100 ms"):
            await request
    finally:
        elapsed = 0.101
        release.set()
        await busy
        await asyncio.gather(request, return_exceptions=True)
        await loop.shutdown_default_executor()
    assert started == []


@asynctest
@pytest.mark.parametrize("cancels", [False, True])
async def test_late_token_failure_cannot_escape_as_a_provider_error(
    monkeypatch: pytest.MonkeyPatch, *, cancels: bool
) -> None:
    elapsed = 0.0
    monkeypatch.setattr(asyncio.get_running_loop(), "time", lambda: elapsed)

    async def token() -> str:
        nonlocal elapsed
        elapsed = 0.101
        if cancels:
            exchange = asyncio.current_task()
            assert exchange is not None
            exchange.cancel("private late provider cancellation")
            await asyncio.sleep(0)
        raise OSError("private late error")

    with pytest.raises(InfrastructureError, match="no reply within 100 ms") as held:
        await load_prompt(host=HOST, name="one", version=1, token=token, request_timeout_ms=100)
    assert held.value.__cause__ is None
    assert held.value.__context__ is None


@asynctest
async def test_abandoned_exchange_is_owned_until_it_finishes_without_logging(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    loop = asyncio.get_running_loop()
    clock = loop.time
    advance = 0.0
    seen: list[str] = []
    entered = asyncio.Event()
    finished = asyncio.Event()
    release: weakref.ReferenceType[asyncio.Event] | None = None
    monkeypatch.setattr(loop, "time", lambda: clock() + advance)
    loop.set_exception_handler(lambda _, context: seen.append(context["message"]))

    async def token() -> str:
        nonlocal release
        gate = asyncio.Event()
        release = weakref.ref(gate)
        entered.set()
        try:
            await gate.wait()
        finally:
            finished.set()
        raise OSError("private late error")

    request = asyncio.create_task(
        load_prompt(host=HOST, name="one", version=1, token=token, request_timeout_ms=30_000)
    )
    await asyncio.wait_for(entered.wait(), timeout=2)
    advance = 30.001
    done, _ = await asyncio.wait({request}, timeout=2)
    assert request in done, "caller did not reach its timeout"
    with pytest.raises(InfrastructureError, match="no reply within 30000 ms"):
        await request
    del request
    gc.collect()
    assert seen == []
    assert release is not None
    gate = release()
    assert gate is not None
    assert len(api_module._EXCHANGES) == 1
    exchange = next(iter(api_module._EXCHANGES))
    gate.set()
    await asyncio.wait_for(finished.wait(), timeout=2)
    done, _ = await asyncio.wait({exchange}, timeout=1)
    assert exchange in done, "released exchange did not finish"
    assert not api_module._EXCHANGES
    gc.collect()
    assert seen == []


@pytest.mark.parametrize("phase", ["token", "transport"])
@pytest.mark.parametrize("raises_on_cancel", [False, True])
def test_timed_out_exchange_does_not_log_during_debug_shutdown(
    monkeypatch: pytest.MonkeyPatch, phase: str, *, raises_on_cancel: bool
) -> None:
    logged: list[str] = []

    async def run() -> None:
        loop = asyncio.get_running_loop()
        elapsed = 0.0
        monkeypatch.setattr(loop, "time", lambda: elapsed)
        loop.set_exception_handler(lambda _, context: logged.append(context["message"]))
        entered = asyncio.Event()

        async def blocked(*_: object) -> Never:
            entered.set()
            try:
                await asyncio.Future[None]()
            except asyncio.CancelledError:
                if raises_on_cancel:
                    raise OSError("private teardown failure") from None
                raise
            raise AssertionError("unexpectedly unblocked")

        request = asyncio.create_task(
            load_prompt(
                host=HOST,
                name="one",
                version=1,
                token=blocked if phase == "token" else None,
                transport=blocked if phase == "transport" else None,
                request_timeout_ms=100,
            )
        )
        await entered.wait()
        elapsed = 0.101
        with pytest.raises(InfrastructureError, match="no reply within 100 ms"):
            await request

    asyncio.run(run(), debug=True)
    assert not api_module._EXCHANGES
    assert logged == []


@pytest.mark.parametrize("returned", ["coroutine", "wrapper", "failed future"])
@pytest.mark.parametrize("phase", ["active loop", "runner shutdown", "closed loop"])
def test_abandoned_exchange_disposes_an_awaitable_returned_late_by_a_worker(
    monkeypatch: pytest.MonkeyPatch,
    recwarn: pytest.WarningsRecorder,
    returned: str,
    phase: str,
) -> None:
    logged: list[str] = []
    started: list[str] = []
    release = Event()
    worker_timed_out = Event()

    async def run() -> None:
        loop = asyncio.get_running_loop()
        clock = loop.time
        advance = 0.0
        monkeypatch.setattr(loop, "time", lambda: clock() + advance)
        loop.set_exception_handler(lambda _, context: logged.append(context["message"]))
        entered = asyncio.Event()
        future: asyncio.Future[HttpResponse] | None = None
        if returned == "failed future":
            future = loop.create_future()
            future.set_exception(OSError("private transport failure"))

        async def reply() -> HttpResponse:
            started.append(returned)
            raise AssertionError("late coroutine must not run")

        class WrappedReply(Coroutine[Any, Any, HttpResponse]):
            def __init__(self) -> None:
                self.inner = reply()

            def __await__(self) -> Generator[Any, None, HttpResponse]:
                return self.inner.__await__()

            def send(self, value: Any) -> Any:
                return self.inner.send(value)

            def throw(self, *args: Any) -> Any:
                return self.inner.throw(*args)

            def close(self) -> None:
                self.inner.close()

        def transport(_: HttpRequest) -> Awaitable[HttpResponse]:
            loop.call_soon_threadsafe(entered.set)
            if not release.wait(2):
                worker_timed_out.set()
                raise AssertionError("worker did not get its release signal")
            if returned == "wrapper":
                return WrappedReply()
            return reply() if future is None else future

        request = asyncio.create_task(
            load_prompt(
                host=HOST, name="one", version=1, transport=transport, request_timeout_ms=30_000
            )
        )
        try:
            try:
                await asyncio.wait_for(entered.wait(), timeout=2)
            except TimeoutError:
                pytest.fail("worker did not start")
            exchange = next(iter(api_module._EXCHANGES))
            if phase == "runner shutdown":
                exchange.add_done_callback(lambda _: release.set())
            advance = 30.001
            done, _ = await asyncio.wait({request}, timeout=2)
            assert request in done, "caller did not reach its request timeout"
            with pytest.raises(InfrastructureError, match="no reply within 30000 ms"):
                await request
        finally:
            if phase == "active loop":
                release.set()
        if phase == "active loop":
            done, _ = await asyncio.wait({exchange}, timeout=2)
            assert exchange in done, "released exchange did not finish"
        elif phase == "closed loop":
            tasks = [task for task in asyncio.all_tasks() if task is not asyncio.current_task()]
            for task in tasks:
                task.cancel()
            _, pending = await asyncio.wait(tasks, timeout=2)
            assert not pending, "loop tasks did not finish at shutdown"

    if phase == "closed loop":
        loop = asyncio.new_event_loop()
        loop.set_debug(True)
        pool = ThreadPoolExecutor(max_workers=1)
        loop.set_default_executor(pool)
        try:
            loop.run_until_complete(run())
        finally:
            loop.close()
            release.set()
            pool.shutdown()
    else:
        asyncio.run(run(), debug=True)
    gc.collect()
    assert not worker_timed_out.is_set()
    assert not api_module._EXCHANGES
    assert started == []
    assert [str(warning.message) for warning in recwarn] == []
    assert logged == []


@asynctest
async def test_completed_transport_future_omits_its_exception_message() -> None:
    reply: asyncio.Future[HttpResponse] = asyncio.get_running_loop().create_future()
    original = OSError("bad auth Bearer fake-token")
    reply.set_exception(original)
    with pytest.raises(InfrastructureError, match="failed: transport failed") as raised:
        await load_prompt(
            host=HOST,
            name="one",
            version=1,
            token="fake-token",
            transport=lambda _: reply,
        )
    assert raised.value.__cause__ is None
    assert raised.value.__context__ is None


@pytest.mark.parametrize("reply_at", [0.099, 0.101], ids=["timely reply", "late reply"])
@pytest.mark.parametrize("fails", [False, True], ids=["HTTP status", "transport timeout"])
def test_passes_the_remaining_budget_and_awaits_the_transport_future(
    monkeypatch: pytest.MonkeyPatch, reply_at: float, *, fails: bool
) -> None:
    logged: list[str] = []

    async def run() -> None:
        loop = asyncio.get_running_loop()
        elapsed = 0.0
        monkeypatch.setattr(loop, "time", lambda: elapsed)
        loop.set_exception_handler(lambda _, context: logged.append(str(context["message"])))
        future: asyncio.Future[HttpResponse] = loop.create_future()
        budgets: list[float] = []
        saved: list[HttpRequest] = []

        async def token() -> str:
            nonlocal elapsed
            elapsed = 0.060
            return "fake-token"

        def resume_waiter() -> None:
            nonlocal elapsed
            elapsed = 0.102

        def complete(authorization: str) -> None:
            nonlocal elapsed
            elapsed = reply_at
            if fails:
                future.set_exception(TimeoutError(f"socket timed out for {authorization}"))
            else:
                future.set_result(HttpResponse(503, b"backend unavailable"))
            # Let the exchange observe the ready reply before the client waiting for it resumes.
            loop.call_soon(resume_waiter)

        async def transport(request: HttpRequest) -> HttpResponse:
            budgets.append(request.timeout)
            saved.append(request)
            loop.call_soon(complete, request.headers["authorization"])
            return await future

        expected = "failed: transport failed" if fails else "returned 503: backend unavailable"
        if reply_at >= 0.1:
            expected = "no reply within 100 ms"
        with pytest.raises(InfrastructureError, match=expected):
            await load_prompt(
                host=HOST,
                name="one",
                version=1,
                token=token,
                transport=transport,
                request_timeout_ms=100,
            )
        assert budgets == pytest.approx([0.040])
        assert elapsed == 0.102
        assert "authorization" not in saved[0].headers

    asyncio.run(run())
    gc.collect()
    assert logged == []


def test_releases_the_cancelled_future_reason_and_request_authorization() -> None:
    class Reason(str):
        pass

    requests: list[HttpRequest] = []
    reasons: list[weakref.ReferenceType[Reason]] = []

    async def load() -> None:
        loop = asyncio.get_running_loop()

        def transport(request: HttpRequest) -> asyncio.Future[HttpResponse]:
            requests.append(request)
            reply: asyncio.Future[HttpResponse] = loop.create_future()
            reason = Reason(f"cancelled for {request.headers['authorization']}")
            reasons.append(weakref.ref(reason))
            reply.cancel(reason)
            return reply

        await load_prompt(
            host=HOST, name="one", version=1, token=lambda: "fake-token", transport=transport
        )

    with pytest.raises(InfrastructureError, match="failed: transport failed") as held:
        asyncio.run(load())
    gc.collect()
    assert reasons[0]() is None
    assert "authorization" not in requests[0].headers
    assert held.value.__context__ is None


@asynctest
async def test_does_not_format_the_original_transport_exception() -> None:
    formatted: list[bool] = []

    class Failure(OSError):
        def __str__(self) -> str:
            formatted.append(True)
            return "transport disconnected with Bearer fake-token"

    def transport(_: HttpRequest) -> HttpResponse:
        raise Failure

    with pytest.raises(InfrastructureError, match="failed: transport failed"):
        await load_prompt(
            host=HOST,
            name="one",
            version=1,
            token="fake-token",
            transport=transport,
        )
    assert formatted == []
