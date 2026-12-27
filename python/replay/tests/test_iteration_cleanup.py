"""Eager upstream cleanup is checked before append, save, and response delivery."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Iterator

import pytest

from evalmany.core import InfrastructureError
from evalmany.replay import Cassette, _state
from python.replay.tests.support import FAMILIES, ByteChunks, native_backend


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("scenario", ["ok", "overflow", "truncated"])
def test_cleanup_failure_is_deferred_without_hiding_capture_failure(
    family: str, monkeypatch: pytest.MonkeyPatch, *, asynchronous: bool, scenario: str
) -> None:
    client, integration = native_backend(family)
    monkeypatch.setattr(_state, "MAX_STREAM_BYTES", 4)
    cleanup = OSError("upstream close failed: " + "x" * 4096)
    rows: Cassette = []
    saves: list[int] = []

    class Source(ByteChunks):
        def close(self) -> None:
            raise cleanup

        async def aclose(self) -> None:
            raise cleanup

    payload = {"ok": b"1234", "overflow": b"12345", "truncated": b"123\xc3"}[scenario]
    stream = Source([payload])

    transport = integration.recording_transport(
        client.MockTransport(
            lambda _: client.Response(
                200, headers={"content-type": "text/event-stream"}, stream=stream
            )
        ),
        rows,
        save=lambda _: saves.append(1),
    )

    def sync_read() -> None:
        with client.Client(transport=transport) as native:
            if scenario == "overflow":
                request = native.build_request("GET", "https://model.test/stream")
                live = native.send(request, stream=True)
                parts = live.iter_bytes()
                assert next(parts) == payload
                with pytest.raises(OSError, match="upstream close failed") as upstream:
                    next(parts)
                assert upstream.value is cleanup
            else:
                assert native.get("https://model.test/stream").content == payload

    async def async_read() -> None:
        async with client.AsyncClient(transport=transport) as native:
            if scenario == "overflow":
                request = native.build_request("GET", "https://model.test/stream")
                live = await native.send(request, stream=True)
                parts = live.aiter_bytes()
                assert await anext(parts) == payload
                with pytest.raises(OSError, match="upstream close failed") as upstream:
                    await anext(parts)
                assert upstream.value is cleanup
            else:
                assert (await native.get("https://model.test/stream")).content == payload

    message = {
        "ok": "upstream close failed",
        "overflow": "decoded-response cap",
        "truncated": "UTF-8",
    }[scenario]
    with pytest.raises(InfrastructureError, match=message) as caught:
        asyncio.run(async_read()) if asynchronous else sync_read()
    assert caught.value.__cause__ is None
    if scenario == "truncated":
        (note,) = caught.value.__notes__
        assert "upstream close failed" in note
        assert len(note) < 512
        assert "UnicodeDecodeError" in str(caught.value)
    else:
        assert not getattr(caught.value, "__notes__", ())
        assert len(str(caught.value)) < 512
    assert rows == []
    assert saves == []


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("failed_read", [False, True])
def test_task_cancelled_during_upstream_aclose_stays_cancelled(
    family: str, *, failed_read: bool
) -> None:
    client, integration = native_backend(family)

    async def run() -> None:
        entered = asyncio.Event()

        class Source(ByteChunks):
            async def __aiter__(self) -> AsyncIterator[bytes]:
                if failed_read:
                    raise client.ReadError("upstream read failed")
                yield b"data: ok\n\n"

            async def aclose(self) -> None:
                entered.set()
                await asyncio.Event().wait()

        transport = integration.recording_transport(
            client.MockTransport(
                lambda _: client.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    stream=Source([b"data: ok\n\n"]),
                )
            ),
            [],
        )
        closing = asyncio.create_task(
            transport.handle_async_request(client.Request("GET", "https://model.test/stream"))
        )
        await entered.wait()
        closing.cancel()
        with pytest.raises(asyncio.CancelledError):
            await closing
        assert closing.cancelled()

    asyncio.run(run())


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("control_type", [KeyboardInterrupt, SystemExit])
def test_sync_upstream_close_preserves_control_flow(
    family: str, control_type: type[BaseException]
) -> None:
    client, integration = native_backend(family)
    control = control_type("stop")

    class Source(ByteChunks):
        def close(self) -> None:
            raise control

    transport = integration.recording_transport(
        client.MockTransport(
            lambda _: client.Response(
                200,
                headers={"content-type": "text/event-stream"},
                stream=Source([b"data: ok\n\n"]),
            )
        ),
        [],
    )
    with pytest.raises(control_type) as caught:
        transport.handle_request(client.Request("GET", "https://model.test/stream"))
    assert caught.value is control


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
def test_native_content_decoder_failure_releases_iterator_before_stream(
    family: str, *, asynchronous: bool
) -> None:
    http, adapter = native_backend(family)
    events: list[str] = []

    class Source(ByteChunks):
        def __iter__(self) -> Iterator[bytes]:
            try:
                yield b"not gzip"
            finally:
                events.append("iterator released")

        async def __aiter__(self) -> AsyncIterator[bytes]:
            try:
                yield b"not gzip"
            finally:
                events.append("iterator released")

        def close(self) -> None:
            events.append("stream closed")

        async def aclose(self) -> None:
            self.close()

    transport = adapter.recording_transport(
        http.MockTransport(
            lambda _: http.Response(
                200,
                headers={"content-type": "application/json", "content-encoding": "gzip"},
                stream=Source([]),
            )
        ),
        [],
    )
    request = http.Request("GET", "https://model.test/")

    async def run() -> None:
        with pytest.raises(http.DecodingError) as caught:
            await transport.handle_async_request(request)
        assert caught.value.request is request
        assert events == ["iterator released", "stream closed"]

    if asynchronous:
        asyncio.run(run())
    else:
        with pytest.raises(http.DecodingError) as caught:
            transport.handle_request(request)
        assert caught.value.request is request
        assert events == ["iterator released", "stream closed"]


@pytest.mark.parametrize("family", FAMILIES)
def test_explicit_close_reports_save_failure_inside_handled_interrupt(family: str) -> None:
    http, adapter = native_backend(family)
    save_failure = OSError("disk full")

    def save(_: Cassette) -> None:
        raise save_failure

    def close_upstream() -> None:
        raise OSError("upstream shutdown failed: " + "x" * 4096)

    upstream = http.MockTransport(lambda _: http.Response(200, json={"ok": True}))
    upstream.close = close_upstream
    transport = adapter.recording_transport(upstream, [], save=save)
    response = transport.handle_request(http.Request("GET", "https://model.test/"))
    assert response.json() == {"ok": True}
    with pytest.raises(InfrastructureError, match="disk full") as before_close:
        transport.handle_request(http.Request("GET", "https://model.test/"))
    before_close.value.add_note("case id 42")
    interrupt = KeyboardInterrupt()
    try:
        raise interrupt
    except KeyboardInterrupt:
        with pytest.raises(InfrastructureError, match="disk full") as caught:
            transport.close()
    assert caught.value.__cause__ is None
    assert caught.value is not before_close.value
    assert before_close.value.__notes__ == ["case id 42"]
    (note,) = caught.value.__notes__
    assert "upstream shutdown failed" in note
    assert len(note) < 512
    with pytest.raises(InfrastructureError, match="disk full") as closed_again:
        transport.close()
    assert closed_again.value is not caught.value
    assert closed_again.value.__notes__ == [note]
    assert not getattr(interrupt, "__notes__", [])


@pytest.mark.parametrize("family", FAMILIES)
def test_preserves_first_shutdown_failure_and_notes_later_failures(family: str) -> None:
    http, adapter = native_backend(family)
    first = OSError("first upstream close failure")
    failures = iter((first, OSError("second upstream close failure")))

    def close_upstream() -> None:
        raise next(failures)

    upstream = http.MockTransport(lambda _: http.Response(200, json={"ok": True}))
    upstream.close = close_upstream
    transport = adapter.recording_transport(upstream, [])
    with pytest.raises(InfrastructureError, match="first upstream close failure") as held:
        transport.close()
    held.value.add_note("case id 42")
    with pytest.raises(InfrastructureError, match="first upstream close failure") as later:
        transport.close()
    assert later.value is not held.value
    assert str(later.value) == str(held.value)
    assert later.value.__cause__ is None
    assert held.value.__notes__ == ["case id 42"]
    assert later.value.__notes__ == [
        "upstream transport close failed: OSError: second upstream close failure",
    ]


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("with_save_failure", [False, True])
def test_shutdown_formats_errors_outside_recorder_lock(
    family: str, *, with_save_failure: bool
) -> None:
    http, adapter = native_backend(family)
    save_failure = OSError("disk full")
    nested: list[InfrastructureError] = []

    class ShutdownError(OSError):
        def __str__(self) -> str:
            lock = transport.core.state.lock
            # Only a deadlock safety net: formatting does not need to wait on the recorder.
            if not lock.acquire(timeout=1):
                return "formatter could not reacquire recorder lock"
            lock.release()
            with pytest.raises(InfrastructureError) as caught:
                transport.close()
            nested.append(caught.value)
            return "first shutdown failure"

    shutdown = ShutdownError()
    errors = iter((shutdown, OSError("nested shutdown failure")))

    def close_upstream() -> None:
        raise next(errors)

    def save(_: Cassette) -> None:
        raise save_failure

    upstream = http.MockTransport(lambda _: http.Response(200, json=1))
    upstream.close = close_upstream
    transport = adapter.recording_transport(upstream, [], save=save if with_save_failure else None)
    if with_save_failure:
        request = http.Request("GET", "https://model.test/")
        transport.handle_request(request)
        with pytest.raises(InfrastructureError, match="disk full") as before:
            transport.handle_request(request)
        before.value.add_note("caller note")

    with pytest.raises(InfrastructureError) as outer:
        transport.close()
    assert len(nested) == 1, "formatting could not reenter recorder close"
    assert nested[0] is not outer.value
    assert nested[0].__cause__ is outer.value.__cause__ is None
    if with_save_failure:
        assert str(nested[0]) == str(outer.value)
        assert before.value.__notes__ == ["caller note"]
        assert outer.value.__notes__ == [
            "upstream transport close failed: ShutdownError: first shutdown failure",
        ]
    else:
        assert str(nested[0]) == "recording_transport: upstream transport close failed"
        assert str(outer.value).endswith(": ShutdownError: first shutdown failure")
        assert outer.value.__notes__ == [
            "upstream transport close failed: OSError: nested shutdown failure",
        ]


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
def test_retained_failure_bounds_shutdown_notes(family: str, *, asynchronous: bool) -> None:
    http, adapter = native_backend(family)
    io_failure = OSError("disk full")
    calls = 0

    def save(_: Cassette) -> None:
        raise io_failure

    def close_upstream() -> None:
        nonlocal calls
        calls += 1
        raise OSError(f"upstream shutdown {calls}")

    async def aclose_upstream() -> None:
        close_upstream()

    upstream = http.MockTransport(lambda _: http.Response(200, json=1))
    upstream.close = close_upstream
    upstream.aclose = aclose_upstream
    transport = adapter.recording_transport(upstream, [], save=save)
    request = http.Request("GET", "https://model.test/")

    def check_failure(failure: InfrastructureError) -> None:
        assert failure.__cause__ is None
        assert failure.__notes__ == [
            "upstream transport close failed: OSError: upstream shutdown 1"
        ]

    async def run() -> None:
        await transport.handle_async_request(request)
        with pytest.raises(InfrastructureError, match="disk full") as held:
            await transport.handle_async_request(request)
        held.value.add_note("caller note")
        for _ in range(10):
            with pytest.raises(InfrastructureError, match="disk full") as later:
                await transport.aclose()
            assert later.value is not held.value
            check_failure(later.value)
        assert held.value.__notes__ == ["caller note"]
        assert calls == 10

    if asynchronous:
        asyncio.run(run())
    else:
        transport.handle_request(request)
        with pytest.raises(InfrastructureError, match="disk full") as held:
            transport.handle_request(request)
        held.value.add_note("caller note")
        for _ in range(10):
            with pytest.raises(InfrastructureError, match="disk full") as later:
                transport.close()
            assert later.value is not held.value
            check_failure(later.value)
        assert held.value.__notes__ == ["caller note"]
        assert calls == 10


@pytest.mark.parametrize("family", FAMILIES)
def test_handled_child_cancellation_cannot_suppress_another_recorder(family: str) -> None:
    http, adapter = native_backend(family)
    save_failure = OSError("disk full")

    def save(_: Cassette) -> None:
        raise save_failure

    async def close_upstream() -> None:
        raise OSError("upstream shutdown failed")

    async def use() -> None:
        upstream = http.MockTransport(lambda _: http.Response(200, json={"ok": True}))
        upstream.aclose = close_upstream
        transport = adapter.recording_transport(upstream, [], save=save)
        async with http.AsyncClient(transport=transport) as client:
            assert (await client.get("https://model.test/")).json() == {"ok": True}

    async def run() -> None:
        child = asyncio.create_task(asyncio.sleep(0))
        child.cancel()
        try:
            await child
        except asyncio.CancelledError as unrelated:
            with pytest.raises(InfrastructureError, match="disk full") as caught:
                await use()
            cancellation = unrelated
        assert caught.value.__cause__ is None
        assert "upstream shutdown failed" in "\n".join(caught.value.__notes__)
        assert not getattr(cancellation, "__notes__", [])

    asyncio.run(run())


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("control_first", [False, True])
def test_wire_handoff_keeps_control_exception_during_close(
    family: str, *, asynchronous: bool, control_first: bool
) -> None:
    http, adapter = native_backend(family)
    control = asyncio.CancelledError("stop") if asynchronous else KeyboardInterrupt("stop")
    ordinary = OSError("cleanup problem")
    first, second = (control, ordinary) if control_first else (ordinary, control)
    events: list[str] = []

    class Source(ByteChunks):
        def __iter__(self) -> Iterator[bytes]:
            try:
                yield b"\xff"
            finally:
                events.append("iterator")
                raise first

        async def __aiter__(self) -> AsyncIterator[bytes]:
            try:
                yield b"\xff"
            finally:
                events.append("iterator")
                raise first

        def close(self) -> None:
            events.append("stream")
            raise second

        async def aclose(self) -> None:
            self.close()

    upstream = http.MockTransport(
        lambda _: http.Response(
            200, headers={"content-type": "text/event-stream"}, stream=Source([])
        )
    )
    recorder = adapter.recording_transport(upstream, [])
    request = http.Request("GET", "https://model.test/")

    async def run() -> None:
        response = await recorder.handle_async_request(request)
        await response.aclose()

    def close_live() -> None:
        if asynchronous:
            asyncio.run(run())
        else:
            recorder.handle_request(request).close()

    with pytest.raises(type(control), match="stop") as caught:
        close_live()
    assert caught.value is control
    assert events == ["iterator", "stream"]
    assert any("cleanup problem" in note for note in caught.value.__notes__)


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("control_type", [None, KeyboardInterrupt, asyncio.CancelledError])
def test_native_shutdown_keeps_the_active_control_exception(
    family: str, control_type: type[BaseException] | None
) -> None:
    http, adapter = native_backend(family)
    primary = control_type("original interrupt") if control_type is not None else None

    async def run() -> None:
        closing = asyncio.Event()
        release = asyncio.Event()
        interrupted: list[asyncio.CancelledError] = []
        upstream = http.MockTransport(lambda _: http.Response(200, json="live"))

        async def close_upstream() -> None:
            closing.set()
            try:
                await release.wait()
            except asyncio.CancelledError as error:
                interrupted.append(error)
                raise

        upstream.aclose = close_upstream
        recorder = adapter.recording_transport(upstream, [])

        async def close() -> BaseException:
            try:
                if primary is None:
                    await recorder.aclose()
                else:
                    async with http.AsyncClient(transport=recorder):
                        raise primary
            except BaseException as error:
                return error
            pytest.fail("shutdown must preserve a control exception")

        shutdown = asyncio.create_task(close())
        await closing.wait()
        shutdown.cancel("stop")
        release.set()
        error = await shutdown
        assert len(interrupted) == 1
        if primary is None:
            assert isinstance(error, asyncio.CancelledError)
            assert error is interrupted[0]
        else:
            assert error is primary
            assert "stop" in error.__notes__[0]

    asyncio.run(run())


@pytest.mark.parametrize("family", FAMILIES)
def test_shutdown_diagnostic_cannot_replace_an_unwinding_interrupt(family: str) -> None:
    http, adapter = native_backend(family)
    primary = KeyboardInterrupt("original")

    class CloseError(OSError):
        def __str__(self) -> str:
            raise KeyboardInterrupt("while reporting close")

    def close_upstream() -> None:
        raise CloseError()

    upstream = http.MockTransport(lambda _: http.Response(200))
    upstream.close = close_upstream
    recorder = adapter.recording_transport(upstream, [])

    def use() -> None:
        with http.Client(transport=recorder):
            raise primary

    with pytest.raises(KeyboardInterrupt) as caught:
        use()
    assert caught.value is primary
    assert caught.value.__notes__ == ["upstream transport close failed: CloseError"]


@pytest.mark.parametrize("family", FAMILIES)
def test_native_aclose_releases_task_owned_cancel_scope(family: str) -> None:
    http, adapter = native_backend(family)
    anyio = pytest.importorskip("anyio")

    async def run() -> None:
        scope = anyio.CancelScope()
        closed = False

        async def upstream_response(_: object) -> object:
            scope.__enter__()
            return http.Response(200, json="live")

        async def close_upstream() -> None:
            nonlocal closed
            scope.__exit__(None, None, None)
            closed = True

        upstream = http.MockTransport(upstream_response)
        upstream.aclose = close_upstream
        recorder = adapter.recording_transport(upstream, [])
        try:
            async with http.AsyncClient(transport=recorder) as client:
                assert (await client.get("https://model.test/")).json() == "live"
        finally:
            if not closed:
                scope.__exit__(None, None, None)
        assert closed

    asyncio.run(run())


@pytest.mark.parametrize("family", FAMILIES)
def test_cancelled_anyio_scope_interrupts_native_aclose_without_retry(family: str) -> None:
    http, adapter = native_backend(family)
    anyio = pytest.importorskip("anyio")
    events: list[str] = []

    async def run() -> None:
        upstream = http.MockTransport(lambda _: http.Response(200))

        async def close_upstream() -> None:
            events.append("started")
            try:
                await anyio.lowlevel.checkpoint()
            except asyncio.CancelledError:
                events.append("cancelled")
                raise
            events.append("finished")

        upstream.aclose = close_upstream
        recorder = adapter.recording_transport(upstream, [])
        with anyio.CancelScope() as scope:
            scope.cancel()
            await recorder.aclose()
            pytest.fail("cancelled close returned normally")

    asyncio.run(run())
    assert events == ["started", "cancelled"]
