"""Cancellation must not strand a created MLflow run or delay shutdown without a bound."""

from __future__ import annotations

import asyncio
import contextlib
from typing import Any

import pytest
from mlflow_fake import FakeMlflow
from mlflow_support import HOST, LOG, UPDATE, Recorder, asynctest, deliver, run_with, tiny

# This integration test needs the bus's explicit short deadline, which run_eval does not expose.
from trialkit.core._events import EventBus
from trialkit.report_mlflow import HttpRequest, HttpResponse, mlflow_reporter


@asynctest
@pytest.mark.parametrize("batch_number", [1, 2], ids=["initial params", "final metrics"])
async def test_cancellation_marks_created_run_failed_and_forgets_it(batch_number: int) -> None:
    events, _ = await run_with(Recorder(), tiny())
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, release = asyncio.Event(), asyncio.Event()
    batches = 0

    async def transport(request: HttpRequest) -> HttpResponse:
        nonlocal batches
        if request.url.endswith(LOG):
            batches += 1
            if batches == batch_number:
                entered.set()
                await release.wait()
        return fake.transport(request)

    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)
    target = events[0] if batch_number == 1 else events[-1]
    if batch_number == 2:
        for event in events[:-1]:
            await deliver(reporter, event)
    delivery = asyncio.create_task(deliver(reporter, target))
    await entered.wait()
    delivery.cancel("original cancellation")
    with pytest.raises(asyncio.CancelledError) as raised:
        await delivery
    assert raised.value.args == ("original cancellation",)
    assert fake.runs[0].status == "FAILED"
    assert vars(reporter)["_runs"] == {}
    calls = len(fake.calls)
    await deliver(reporter, events[-1])
    assert len(fake.calls) == calls


@asynctest
async def test_repeated_cancellation_does_not_cancel_terminal_update() -> None:
    events, _ = await run_with(Recorder(), tiny())
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, cleanup_entered, release = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def transport(request: HttpRequest) -> HttpResponse:
        if request.url.endswith(LOG):
            entered.set()
            await asyncio.Future[Any]()
        if request.url.endswith(UPDATE):
            cleanup_entered.set()
            await release.wait()
        return fake.transport(request)

    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)
    delivery = asyncio.create_task(deliver(reporter, events[0]))
    await entered.wait()
    delivery.cancel("original cancellation")
    # A real timer is the deadlock guard; cleanup is coordinated by events, not sleeps.
    try:
        done, _ = await asyncio.wait(
            {asyncio.create_task(cleanup_entered.wait()), delivery},
            timeout=1,
            return_when=asyncio.FIRST_COMPLETED,
        )
        assert cleanup_entered.is_set(), done
        delivery.cancel("second cancellation")
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError) as raised:
        await delivery
    assert raised.value.args == ("original cancellation",)
    assert fake.runs[0].status == "FAILED"


@asynctest
async def test_terminal_cleanup_has_a_bound_even_with_a_long_request_timeout() -> None:
    events, _ = await run_with(Recorder(), tiny())
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, release, cleanup_entered = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def transport(request: HttpRequest) -> HttpResponse:
        if request.url.endswith(LOG):
            entered.set()
            await asyncio.Future[Any]()
        if request.url.endswith(UPDATE):
            cleanup_entered.set()
            await release.wait()
        return fake.transport(request)

    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)
    delivery = asyncio.create_task(deliver(reporter, events[0]))
    await entered.wait()
    delivery.cancel()
    try:
        # This test covers the real 250 ms cleanup timer, not throughput or machine speed.
        done, _ = await asyncio.wait({delivery}, timeout=1)
        assert delivery in done
        assert cleanup_entered.is_set()
        assert vars(reporter)["_runs"] == {}
    finally:
        release.set()
        with contextlib.suppress(asyncio.CancelledError):
            await delivery


@asynctest
async def test_bus_deadline_cancellation_sends_terminal_update() -> None:
    events, _ = await run_with(Recorder(), tiny())
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered = asyncio.Event()

    async def transport(request: HttpRequest) -> HttpResponse:
        if request.url.endswith(LOG):
            entered.set()
            await asyncio.Future[Any]()
        return fake.transport(request)

    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)
    bus = EventBus(events[0]["runId"], [reporter])
    bus.emit(events[0])
    await entered.wait()
    # The test is about the bus's real deadline and the cancellation that it sends.
    errors = await bus.close(timeout_ms=20)
    assert len(errors) == 1
    assert "20 ms" in errors[0].message
    assert fake.runs[0].status == "FAILED"
    assert vars(reporter)["_runs"] == {}
