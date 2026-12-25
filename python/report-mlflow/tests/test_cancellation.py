"""Cancellation must not strand a created MLflow run or delay shutdown without a bound."""

from __future__ import annotations

import asyncio
import json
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
    asynctest,
    deliver,
)

from trialkit.core import InfrastructureError

# This integration test needs the bus's explicit short deadline, which run_eval does not expose.
from trialkit.core._events import EventBus
from trialkit.report_mlflow import HttpRequest, HttpResponse, _reporter, mlflow_reporter

_FIXTURES = Path(__file__).resolve().parents[3] / "spec/fixtures"
_DEADLINE_FIXTURE = _FIXTURES / "mlflow-deadlines.json"
_DEADLINE_CASES = json.loads(_DEADLINE_FIXTURE.read_text("utf-8"))
_FAILED_TIME_FIXTURE = _FIXTURES / "mlflow-failed-times.json"
_FAILED_TIMES = json.loads(_FAILED_TIME_FIXTURE.read_text("utf-8"))
_FAILED_TIME_CASES = [
    row for row in _FAILED_TIMES["cases"] if row["phase"] != "collection"
]  # Only TypeScript accepts a separate abort signal for a collecting event.


@pytest.mark.parametrize("row", _FAILED_TIME_CASES, ids=lambda row: row["why"])
@asynctest
async def test_failed_end_time_is_the_time_of_abandonment(
    row: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    event = traced_events()[0]
    event["time"] = _FAILED_TIMES["start"]
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, release = asyncio.Event(), asyncio.Event()
    phase = row["phase"]
    now_ms = 0
    monkeypatch.setattr(_reporter, "time_ns", lambda: now_ms * 1_000_000)

    async def transport(request: HttpRequest) -> HttpResponse:
        nonlocal now_ms
        response = fake.transport(request)
        if request.url.endswith(LOG):
            if phase == "failure":
                now_ms = row["abandonedMs"]
                return HttpResponse(400, b'{"error_code":"INVALID_PARAMETER_VALUE"}')
            if phase == "inFlight":
                entered.set()
                await release.wait()
        return response

    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)
    if phase == "idle":
        await deliver(reporter, event)
        caller = asyncio.current_task()
        assert caller is not None
        now_ms = row["abandonedMs"]
        caller.cancel()
        with pytest.raises(asyncio.CancelledError):
            await deliver(reporter, traced_events()[-1])
    else:

        def cancel_after_work(_run_id: str, _mlflow_run_id: str) -> None:
            work = asyncio.current_task()
            assert work is not None

            def cancel_waiter(finished: asyncio.Task[None]) -> None:
                nonlocal now_ms
                assert finished.exception() is None
                now_ms = row["abandonedMs"]
                delivery.cancel()

            work.add_done_callback(cancel_waiter)

        if phase == "handoff":
            monkeypatch.setattr(reporter, "_on_run", cancel_after_work)
        delivery = asyncio.create_task(deliver(reporter, event))
        if phase == "inFlight":
            await entered.wait()
            now_ms = row["abandonedMs"]
            delivery.cancel()
            await asyncio.sleep(0)  # Deliver cancellation before releasing the in-flight request.
            now_ms = row["settledMs"]
            release.set()
        if phase == "failure":
            with pytest.raises(InfrastructureError, match="returned 400"):
                await delivery
        else:
            with pytest.raises(asyncio.CancelledError):
                await delivery
    assert fake.runs[0].status == "FAILED"
    assert fake.runs[0].end_time == row["endMs"]


@asynctest
async def test_repeated_cancellation_does_not_cancel_terminal_update() -> None:
    event = traced_events()[0]
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, release_request = asyncio.Event(), asyncio.Event()
    cleanup_entered, release = asyncio.Event(), asyncio.Event()

    async def transport(request: HttpRequest) -> HttpResponse:
        if request.url.endswith(LOG):
            entered.set()
            await release_request.wait()
        if request.url.endswith(UPDATE):
            cleanup_entered.set()
            await release.wait()
        return fake.transport(request)

    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)
    delivery = asyncio.create_task(deliver(reporter, event))
    await entered.wait()
    delivery.cancel("original cancellation")
    release_request.set()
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
async def test_terminal_cleanup_gives_the_transport_a_short_budget(
    caplog: pytest.LogCaptureFixture,
) -> None:
    event = traced_events()[0]
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, release = asyncio.Event(), asyncio.Event()
    cleanup_budgets: list[float] = []

    async def transport(request: HttpRequest) -> HttpResponse:
        if request.url.endswith(LOG):
            entered.set()
            await release.wait()
        if request.url.endswith(UPDATE):
            cleanup_budgets.append(request.timeout)
            raise TimeoutError("cleanup timed out")
        return fake.transport(request)

    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)
    delivery = asyncio.create_task(deliver(reporter, event))
    await entered.wait()
    delivery.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await delivery
    assert f"{fake.runs[0].id} may remain RUNNING" in caplog.text
    (budget,) = cleanup_budgets
    assert 0 < budget <= 0.250
    assert vars(reporter)["_runs"] == {}


@asynctest
async def test_bus_deadline_cancellation_sends_terminal_update(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    event = traced_events()[0]
    fake = FakeMlflow(experiments=[("7", "evals")])
    elapsed = 0.0
    monkeypatch.setattr(asyncio.get_running_loop(), "time", lambda: elapsed)
    entered = asyncio.Event()
    release = asyncio.Event()

    async def transport(request: HttpRequest) -> HttpResponse:
        if request.url.endswith(LOG):
            entered.set()
            await release.wait()
        return fake.transport(request)

    reporter = mlflow_reporter(
        host=HOST, experiment_id="7", transport=transport, request_timeout_ms=100
    )
    bus = EventBus(event["runId"], [reporter])
    bus.emit(event)
    closing = asyncio.create_task(bus.close(timeout_ms=20))
    try:
        await entered.wait()
        delivery = bus._deliveries[0].tail
        assert isinstance(delivery, asyncio.Task)
        for _ in range(16):
            await asyncio.sleep(0)
        elapsed = 0.03
        for _ in range(16):
            if delivery.cancelling():
                break
            await asyncio.sleep(0)
        assert delivery.cancelling(), "the bus must cancel before the transport replies"
    finally:
        release.set()
    errors = await closing
    assert len(errors) == 1
    assert "20 ms" in errors[0].message
    assert fake.runs[0].status == "FAILED"
    assert vars(reporter)["_runs"] == {}


def traced_events() -> list[dict[str, Any]]:
    path = Path(__file__).resolve().parents[3] / "spec/fixtures/mlflow/traced-trials.json"
    events: list[dict[str, Any]] = json.loads(path.read_text("utf-8"))["events"]
    return events


@asynctest
@pytest.mark.parametrize("use_provider", [False, True])
async def test_pending_cancel_prevents_dispatch_but_a_handled_cancel_does_not(
    *, use_provider: bool
) -> None:
    fake = FakeMlflow(experiments=[("7", "evals")])
    lookups = 0

    class Transport:
        async def __call__(self, request: HttpRequest) -> HttpResponse:
            return fake.transport(request)

    def token() -> str:
        nonlocal lookups
        lookups += 1
        return "token"

    reporter = mlflow_reporter(
        host=HOST,
        experiment_id="7",
        token=token if use_provider else "token",
        transport=Transport(),
    )
    event = traced_events()[0]
    task = asyncio.current_task()
    assert task is not None
    task.cancel("before dispatch")
    with pytest.raises(asyncio.CancelledError, match="before dispatch"):
        await deliver(reporter, event)
    assert fake.calls == []
    assert lookups == 0
    assert task.cancelling()
    await deliver(reporter, event)
    assert [call.path for call in fake.calls] == [CREATE, LOG]
    assert lookups == (2 if use_provider else 0)


@asynctest
async def test_pending_cancellation_on_completion_fails_an_idle_run() -> None:
    fake = FakeMlflow(experiments=[("7", "evals")])
    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=fake.transport)
    events = traced_events()
    await deliver(reporter, events[0])
    task = asyncio.current_task()
    assert task is not None
    task.cancel("before completion")
    with pytest.raises(asyncio.CancelledError, match="before completion"):
        await deliver(reporter, events[-1])
    assert [call.path for call in fake.calls] == [CREATE, LOG, UPDATE]
    assert fake.runs[0].status == "FAILED"


@pytest.mark.parametrize("case", _DEADLINE_CASES["cases"], ids=lambda case: str(case["atMs"]))
@pytest.mark.parametrize("asynchronous", [False, True], ids=["plain", "async"])
@asynctest
async def test_dispatches_create_only_before_the_request_deadline(
    monkeypatch: pytest.MonkeyPatch, case: dict[str, Any], *, asynchronous: bool
) -> None:
    loop = asyncio.get_running_loop()
    elapsed = 0.0
    monkeypatch.setattr(loop, "time", lambda: elapsed)
    monkeypatch.setattr(loop, "_clock_resolution", 0.015625)
    fake = FakeMlflow(experiments=[("7", "evals")])
    timeout = _DEADLINE_CASES["timeoutMs"]

    async def token() -> str:
        nonlocal elapsed
        elapsed = case["atMs"] / 1000
        return "token"

    class Transport:
        async def __call__(self, request: HttpRequest) -> HttpResponse:
            return fake.transport(request)

    reporter = mlflow_reporter(
        host=HOST,
        experiment_id="7",
        request_timeout_ms=timeout,
        token=token,
        transport=Transport() if asynchronous else fake.transport,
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
async def test_abandonment_does_not_cancel_the_future_returned_by_a_sync_token_provider() -> None:
    fake = FakeMlflow(experiments=[("7", "evals")])
    loop = asyncio.get_running_loop()
    credential: asyncio.Future[str] = loop.create_future()
    entered = asyncio.Event()
    requests = 0

    def token() -> str | asyncio.Future[str]:
        nonlocal requests
        requests += 1
        if requests == 1:
            loop.call_soon_threadsafe(entered.set)
            return credential
        return "cleanup-token"

    reporter = mlflow_reporter(host=HOST, experiment_id="7", token=token, transport=fake.transport)
    delivery = asyncio.create_task(deliver(reporter, traced_events()[0]))
    await entered.wait()
    delivery.cancel("during token lookup")
    try:
        await asyncio.sleep(0)
        assert not delivery.done()
        assert not credential.done()
        assert fake.calls == []
    finally:
        credential.set_result("create-token")
    with pytest.raises(asyncio.CancelledError, match="during token lookup"):
        await delivery
    assert [(call.path, call.headers["authorization"]) for call in fake.calls] == [
        (CREATE, "Bearer create-token"),
        (UPDATE, "Bearer cleanup-token"),
    ]
    assert fake.runs[0].status == "FAILED"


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
    release.set()
    try:
        with pytest.raises(asyncio.CancelledError):
            await first
    finally:
        await second
    await deliver(reporter, {**events[-1], "runId": "survivor"})
    assert [call.path for call in fake.calls].count(GET_BY_NAME) == 1
    assert [call.path for call in fake.calls].count(CREATE) == 1
    assert [run.status for run in fake.runs] == ["FINISHED"]


@asynctest
@pytest.mark.parametrize("hold", ["create", "initial", "final", "finished", "assessment"])
async def test_abandonment_drains_the_current_request_without_interrupting_it(hold: str) -> None:
    events = traced_events()
    if hold == "initial":
        events[0]["labels"] = {f"label{n}": "v" for n in range(250)}
    elif hold == "final":
        for event in events:
            if event["type"] == "CaseStarted" and event["caseId"] == "refund":
                event["tags"] = [f"tag-{n}" for n in range(175)]
    fake = FakeMlflow(experiments=[("7", "evals")])
    entered, release = asyncio.Event(), asyncio.Event()
    interrupted = False
    batches = 0

    async def transport(request: HttpRequest) -> HttpResponse:
        nonlocal batches, interrupted
        response = fake.transport(request)
        if request.url.endswith(LOG):
            batches += 1
        if not entered.is_set() and (
            (hold == "create" and request.url.endswith(CREATE))
            or (request.url.endswith(LOG) and (hold, batches) in {("initial", 1), ("final", 2)})
            or (hold == "finished" and request.url.endswith(UPDATE))
            or (hold == "assessment" and request.url.endswith("/assessments"))
        ):
            entered.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                interrupted = True
                raise
        return response

    token_calls = 0

    async def token() -> str:
        nonlocal token_calls
        token_calls += 1
        return f"token-{token_calls}"

    reporter = mlflow_reporter(host=HOST, experiment_id="7", token=token, transport=transport)
    if hold not in {"create", "initial"}:
        for event in events[:-1]:
            await deliver(reporter, event)
    delivery = asyncio.create_task(
        deliver(reporter, events[0 if hold in {"create", "initial"} else -1])
    )
    await entered.wait()
    before = len(fake.calls)
    marker = object()
    delivery.cancel(marker)
    try:
        await asyncio.sleep(0)
        await asyncio.sleep(0)
        assert not interrupted
        assert not delivery.done()
        assert len(fake.calls) == before
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError) as raised:
            await delivery
    assert raised.value.args[0] is marker
    await deliver(reporter, events[-1])
    if hold in {"create", "initial", "final"}:
        (call,) = fake.calls[before:]
        assert call.body["status"] == "FAILED"
        assert call.headers["authorization"] == f"Bearer token-{token_calls}"
    else:
        assert fake.calls[before:] == []
        assert fake.runs[0].status == "FINISHED"


@asynctest
@pytest.mark.parametrize(
    ("run_id", "shown"),
    [
        ("run_1-valid", "run run_1-valid"),
        ("run-secret\n", "a run with an unprintable ID"),
        ("z" * 65, "a run with an unprintable ID"),
        ("r🚧", "a run with an unprintable ID"),
        ("run-printable-secret", "a run with an unprintable ID"),
    ],
)
async def test_only_prints_a_safe_server_id_in_warnings(
    caplog: pytest.LogCaptureFixture, run_id: str, shown: str
) -> None:
    def transport(request: HttpRequest) -> HttpResponse:
        if request.url.endswith(CREATE):
            return HttpResponse(200, json.dumps({"run": {"info": {"run_id": run_id}}}).encode())
        raise OSError("offline")

    reporter = mlflow_reporter(
        host=HOST, experiment_id="7", token=lambda: "printable-secret", transport=transport
    )
    with pytest.raises(InfrastructureError, match="failed: transport failed"):
        await deliver(reporter, traced_events()[0])
    assert caplog.messages == [f"mlflow: {shown} may remain RUNNING; FAILED was not acknowledged"]


@asynctest
@pytest.mark.parametrize("stall", ["request", "cleanup token"])
async def test_abandonment_stops_waiting_and_warns_with_the_run_id(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, stall: str
) -> None:
    fake = FakeMlflow(experiments=[("7", "evals")])
    elapsed = 0.0
    monkeypatch.setattr(asyncio.get_running_loop(), "time", lambda: elapsed)
    entered = asyncio.Event()
    release = asyncio.Event()
    token_calls = 0

    async def token() -> str:
        nonlocal token_calls
        token_calls += 1
        if token_calls == 3 and stall == "cleanup token":
            await release.wait()
        return "fake-token"

    async def transport(request: HttpRequest) -> HttpResponse:
        reply = fake.transport(request)
        if request.url.endswith(LOG):
            entered.set()
            if stall == "request":
                await release.wait()
        return reply

    event = traced_events()[0]
    reporter = mlflow_reporter(
        host=HOST, experiment_id="7", token=token, transport=transport, request_timeout_ms=50
    )
    delivery = asyncio.create_task(deliver(reporter, event))
    await entered.wait()
    delivery.cancel("original stop")
    try:
        for _ in range(16):
            await asyncio.sleep(0)
        elapsed = 0.025
        for _ in range(16):
            await asyncio.sleep(0)
        assert not delivery.done()
        elapsed = 0.1
        for _ in range(16):
            await asyncio.sleep(0)
        assert delivery.done(), "delivery outlived the 50 ms request plus 50 ms cleanup budget"
        with pytest.raises(asyncio.CancelledError, match="original stop"):
            await delivery
        running = fake.runs[0]
        assert running.status == "RUNNING"
        assert running.id in caplog.text
        assert "RUNNING" in caplog.text
        assert "fake-token" not in caplog.text
        assert token_calls == (3 if stall == "cleanup token" else 2)
    finally:
        release.set()
    await asyncio.sleep(0)
    assert [call.path for call in fake.calls] == [CREATE, LOG]
