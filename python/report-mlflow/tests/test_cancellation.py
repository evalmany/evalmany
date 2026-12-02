"""Cancellation must not strand a created MLflow run or delay shutdown without a bound."""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import Awaitable
from pathlib import Path
from typing import Any

import pytest
from mlflow_fake import FakeMlflow
from mlflow_support import (
    CREATE,
    GET_BY_NAME,
    HOST,
    LOG,
    UPDATE,
    Recorder,
    asynctest,
    deliver,
    run_with,
    tiny,
)

from trialkit.core import InfrastructureError

# This integration test needs the bus's explicit short deadline, which run_eval does not expose.
from trialkit.core._events import EventBus
from trialkit.report_mlflow import HttpRequest, HttpResponse, mlflow_reporter
from trialkit.report_mlflow._reporter import MlflowReporter, check_options

_DEADLINE_FIXTURE = Path(__file__).resolve().parents[3] / "spec/fixtures/mlflow-deadlines.json"
_DEADLINE_CASES = json.loads(_DEADLINE_FIXTURE.read_text("utf-8"))


@asynctest
@pytest.mark.parametrize("batch_number", [1, 2], ids=["initial params", "final metrics"])
async def test_cancellation_marks_created_run_failed_and_forgets_it(batch_number: int) -> None:
    events = traced_events()
    if batch_number == 1:
        events[0]["labels"] = {f"l{n}": "v" for n in range(250)}
    else:
        for event in events:
            if event["type"] == "CaseStarted" and event["caseId"] == "refund":
                event["tags"] = [f"tag-{n}" for n in range(175)]
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, release = asyncio.Event(), asyncio.Event()
    batches = 0

    async def transport(request: HttpRequest) -> HttpResponse:
        nonlocal batches
        reply = fake.transport(request)
        if request.url.endswith(LOG):
            batches += 1
            if batches == batch_number:
                entered.set()
                await release.wait()
        return reply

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
    release.set()
    assert fake.runs[0].status == "FAILED"
    assert vars(reporter)["_runs"] == {}
    calls = len(fake.calls)
    await deliver(reporter, events[-1])
    assert len(fake.calls) == calls
    assert batches == batch_number
    assert [call.body["status"] for call in fake.calls if call.path == UPDATE] == ["FAILED"]
    assert fake.assessments == []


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


def traced_events() -> list[dict[str, Any]]:
    path = Path(__file__).resolve().parents[3] / "spec/fixtures/mlflow/traced-trials.json"
    events: list[dict[str, Any]] = json.loads(path.read_text("utf-8"))["events"]
    return events


@asynctest
@pytest.mark.parametrize("hold", ["finished", "assessment"])
async def test_run_finishes_only_when_its_reply_is_accepted(hold: str) -> None:
    events = traced_events()
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, release = asyncio.Event(), asyncio.Event()

    async def transport(request: HttpRequest) -> HttpResponse:
        reply = fake.transport(request)
        if (
            hold == "finished"
            and request.url.endswith(UPDATE)
            and fake.calls[-1].body["status"] == "FINISHED"
        ) or (hold == "assessment" and request.url.endswith("/assessments")):
            entered.set()
            await release.wait()
        return reply

    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)
    for event in events[:-1]:
        await deliver(reporter, event)
    delivery = asyncio.create_task(deliver(reporter, events[-1]))
    await entered.wait()
    assert fake.runs[0].status == "FINISHED"
    before = len(fake.calls)
    delivery.cancel("original cancellation")
    try:
        with pytest.raises(asyncio.CancelledError, match="original cancellation"):
            await delivery
    finally:
        release.set()
    sent = fake.calls[before:]
    assert [(call.path, call.body["status"]) for call in sent] == (
        [(UPDATE, "FAILED")] if hold == "finished" else []
    )
    assert len(fake.assessments) == (0 if hold == "finished" else 1)
    assert vars(reporter)["_runs"] == {}


@asynctest
@pytest.mark.parametrize("kind", ["valid", "expired", "malformed", "rejected"])
async def test_abandoned_create_is_cleanup_only_within_original_deadline(
    monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    events = traced_events()
    fake = FakeMlflow(experiments=[("7", "evals")])
    token_entered, token_release = asyncio.Event(), asyncio.Event()
    entered, release, cancelled = asyncio.Event(), asyncio.Event(), asyncio.Event()
    returned = asyncio.Event()
    reported: list[tuple[str, str]] = []
    loop = asyncio.get_running_loop()
    real_time = loop.time
    offset = 0.0
    monkeypatch.setattr(loop, "time", lambda: real_time() + offset)

    async def token() -> str:
        token_entered.set()
        await token_release.wait()
        return "token"

    async def transport(request: HttpRequest) -> HttpResponse:
        reply = fake.transport(request)
        if request.url.endswith(CREATE):
            entered.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                cancelled.set()
                await release.wait()  # Even a transport that ignores expiry cannot revive delivery.
            returned.set()
            if kind == "rejected":
                raise OSError("connection closed")
            if kind == "malformed":
                return HttpResponse(200, b'{"run":{"info":{}}}')
        return reply

    settings = check_options(
        "mlflow_reporter",
        host=HOST,
        token=token,
        experiment_id="7",
        experiment_name=None,
        run_name=None,
        request_timeout_ms=10_000,
        transport=transport,
    )
    reporter = MlflowReporter(settings, on_run=lambda *pair: reported.append(pair))
    delivery = asyncio.create_task(deliver(reporter, events[0]))
    await token_entered.wait()
    offset += 6  # Count token time against the create deadline without a wall-clock sleep.
    token_release.set()
    await entered.wait()
    delivery.cancel("original cancellation")
    try:
        with pytest.raises(asyncio.CancelledError, match="original cancellation"):
            await delivery
        assert not cancelled.is_set()
        (continuation,) = reporter._api._late_creates
        if kind == "expired":
            offset += 5  # 11 seconds from token lookup, only 5 since dispatch.
            await asyncio.wait_for(cancelled.wait(), timeout=2)
    finally:
        release.set()
        await asyncio.wait_for(returned.wait(), timeout=2)
    await asyncio.wait_for(continuation, timeout=2)
    await deliver(reporter, events[-1])
    assert [(call.path, (call.body or {}).get("status")) for call in fake.calls] == (
        [(CREATE, None), (UPDATE, "FAILED")] if kind == "valid" else [(CREATE, None)]
    )
    assert reported == []
    assert vars(reporter)["_runs"] == {}


@pytest.mark.parametrize("case", _DEADLINE_CASES["cases"], ids=lambda case: str(case["atMs"]))
@pytest.mark.parametrize("asynchronous", [False, True], ids=["plain", "async"])
@asynctest
async def test_dispatches_create_only_before_the_request_deadline(
    monkeypatch: pytest.MonkeyPatch, case: dict[str, Any], *, asynchronous: bool
) -> None:
    loop = asyncio.get_running_loop()
    elapsed = 0.0
    monkeypatch.setattr(loop, "time", lambda: elapsed)
    fake = FakeMlflow(experiments=[("7", "evals")])
    timeout = _DEADLINE_CASES["timeoutMs"]

    def advance(turns: int) -> None:
        nonlocal elapsed
        if turns:
            loop.call_soon(advance, turns - 1)
        else:
            elapsed = case["atMs"] / 1000

    async def token() -> str:
        if not asynchronous:
            # Advance after token settlement queues the worker, but before the transport runs.
            loop.call_soon(advance, 2)
        return "token"

    async def transport(request: HttpRequest) -> HttpResponse:
        return fake.transport(request)

    def deferred(request: HttpRequest) -> Awaitable[HttpResponse]:
        reply = transport(request)
        advance(0)  # The transport was called on time; its coroutine may still be too late.
        return reply

    reporter = mlflow_reporter(
        host=HOST,
        experiment_id="7",
        request_timeout_ms=timeout,
        token=token,
        transport=deferred if asynchronous else fake.transport,
    )
    first = traced_events()[0]
    if case["dispatched"]:
        await deliver(reporter, first)
    else:
        with pytest.raises(InfrastructureError, match=f"no reply within {timeout} ms"):
            await deliver(reporter, first)
    assert elapsed == case["atMs"] / 1000
    assert any(call.path == CREATE for call in fake.calls) is case["dispatched"]


@asynctest
async def test_abandoning_token_lookup_does_not_dispatch_create() -> None:
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, release, returned = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def token() -> str:
        entered.set()
        with contextlib.suppress(asyncio.CancelledError):
            await release.wait()
        returned.set()
        return "token"

    reporter = mlflow_reporter(host=HOST, experiment_id="7", token=token, transport=fake.transport)
    delivery = asyncio.create_task(deliver(reporter, traced_events()[0]))
    await entered.wait()
    delivery.cancel()
    try:
        with pytest.raises(asyncio.CancelledError):
            await delivery
    finally:
        release.set()
        await asyncio.wait_for(returned.wait(), timeout=2)
    assert fake.calls == []


@asynctest
async def test_shared_experiment_lookup_survives_one_abandoned_waiter() -> None:
    events = traced_events()
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, release = asyncio.Event(), asyncio.Event()

    async def transport(request: HttpRequest) -> HttpResponse:
        reply = fake.transport(request)
        if GET_BY_NAME in request.url:
            entered.set()
            await release.wait()
        return reply

    reporter = mlflow_reporter(host=HOST, experiment_name="evals", transport=transport)
    first = asyncio.create_task(deliver(reporter, events[0]))
    second = asyncio.create_task(deliver(reporter, {**events[0], "runId": "survivor"}))
    await entered.wait()
    first.cancel()
    try:
        with pytest.raises(asyncio.CancelledError):
            await first
    finally:
        release.set()
        await second
    await deliver(reporter, {**events[-1], "runId": "survivor"})
    assert [call.path for call in fake.calls].count(GET_BY_NAME) == 1
    assert [call.path for call in fake.calls].count(CREATE) == 1
    assert [run.status for run in fake.runs] == ["FINISHED"]
