"""Request deadlines own cancellation, even when application callbacks suppress it."""

from __future__ import annotations

import asyncio
import gc
from threading import Event

import pytest
from mlflow_fake import FakeMlflow
from mlflow_support import HOST, asynctest

from trialkit.core import InfrastructureError
from trialkit.report_mlflow import HttpRequest, HttpResponse, load_prompt


@pytest.mark.parametrize("stage", ["token", "transport"])
@pytest.mark.parametrize("caller_cancel", [False, True])
@asynctest
async def test_ignores_a_callback_that_swallows_cancellation(
    stage: str, *, caller_cancel: bool
) -> None:
    fake = FakeMlflow(
        models=[
            {
                "name": "one",
                "versions": [
                    {"tags": {"mlflow.prompt.is_prompt": "true", "mlflow.prompt.text": "hello"}}
                ],
            }
        ]
    )
    entered = asyncio.Event()
    cancelled = asyncio.Event()

    async def late_success() -> None:
        entered.set()
        try:
            await asyncio.Future[None]()
        except asyncio.CancelledError:
            cancelled.set()

    async def token() -> str:
        if stage == "token":
            await late_success()
        return "fake-token"

    async def transport(request: HttpRequest) -> HttpResponse:
        if stage == "transport":
            await late_success()
        return fake.transport(request)

    # The test is about the actual request timer. Allow the async callback to start on Windows.
    task = asyncio.create_task(
        load_prompt(
            host=HOST,
            name="one",
            version=1,
            token=token,
            transport=transport,
            request_timeout_ms=200 if not caller_cancel else 30_000,
        )
    )
    await entered.wait()
    if caller_cancel:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    else:
        with pytest.raises(InfrastructureError, match="no reply within 200 ms"):
            await task
    # Let the owned task process cancellation; its late token or response must be ignored.
    await asyncio.sleep(0)
    assert cancelled.is_set()
    if stage == "token":
        assert fake.calls == []


@pytest.mark.parametrize("state", ["pending", "failed", "late return"])
@asynctest
async def test_discards_a_transport_future_on_timeout(
    monkeypatch: pytest.MonkeyPatch, state: str
) -> None:
    loop = asyncio.get_running_loop()
    future: asyncio.Future[HttpResponse] | None = loop.create_future()
    release = Event()
    elapsed = 0.0
    loop_errors: list[str] = []
    loop.set_exception_handler(
        lambda _, context: loop_errors.append(str(context.get("exception", context["message"])))
    )

    def expire() -> None:
        nonlocal elapsed
        elapsed = 1.0

    def transport(request: HttpRequest) -> asyncio.Future[HttpResponse]:
        reply = future
        assert reply is not None
        if state == "failed":
            loop.call_soon_threadsafe(
                reply.set_exception, OSError(request.headers["authorization"])
            )
        if state == "late return":
            loop.call_soon_threadsafe(expire)
            release.wait()
        else:
            expire()
        return reply

    with monkeypatch.context() as clock:
        clock.setattr(loop, "time", lambda: elapsed)
        try:
            with pytest.raises(InfrastructureError, match="no reply within 1000 ms"):
                await load_prompt(
                    host=HOST,
                    name="one",
                    version=1,
                    token="fake-token",
                    transport=transport,
                    request_timeout_ms=1000,
                )
        finally:
            release.set()

    # A late worker return can reach the loop after the load has already timed out.
    assert future is not None
    await asyncio.wait({future}, timeout=1)
    observed = future.done(), future.cancelled()
    future = None
    gc.collect()
    assert (observed, loop_errors) == ((True, state != "failed"), [])
