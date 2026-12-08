"""Capture and save failures do not change a completed HTTPX exchange."""

from __future__ import annotations

import asyncio
import gc
import gzip
import json
import tracemalloc
import weakref
from collections.abc import AsyncIterator, Iterator
from datetime import timedelta
from itertools import repeat
from pathlib import Path
from typing import Any

import pytest

from python.replay.tests.support import FAMILIES, ByteChunks, native_backend
from trialkit.core import InfrastructureError
from trialkit.replay import Cassette, _state

URL = "https://model.test/stream"
FIXTURE = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/capture-failure.json").read_bytes()
)


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("cached", [False, True])
@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["name"])
def test_native_recording_keeps_failures_outside_the_exchange(
    family: str,
    row: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
    *,
    asynchronous: bool,
    cached: bool,
) -> None:
    http, adapter = native_backend(family)
    chunks = [bytes.fromhex(part) for part in row["hexChunks"]]
    body = b"".join(chunks)
    wire = gzip.compress(body)
    monkeypatch.setattr(_state, "MAX_STREAM_BYTES", FIXTURE["limitBytes"])
    # Use more than one raw read, including one after the decoded limit or invalid byte.
    stream = ByteChunks([wire[offset : offset + 3] for offset in range(0, len(wire), 3)])
    events: list[str] = []
    rows: Cassette = []
    failure = OSError("full disk")

    def save(_: Cassette) -> None:
        assert stream.closes == (0 if cached else 1)
        events.append("save")
        if row["name"] == "save-failure":
            raise failure

    transport = adapter.recording_transport(
        http.MockTransport(
            lambda _: http.Response(
                202,
                headers={"content-type": row["media"], "content-encoding": "gzip"},
                **({"content": wire} if cached else {"stream": stream}),
            )
        ),
        rows,
        save=save,
    )

    message = row["failure"]
    skipped = row.get("skipped", False)
    handoff = not cached and row["name"] in {
        "json-over-cap",
        "stream-over-cap",
        "invalid-utf8-json",
        "invalid-utf8-stream",
    }

    def hook(response: Any) -> None:
        events.append("hook")
        if handoff:
            assert not response.is_closed
            assert not response.is_stream_consumed
            return
        assert response.content == body
        assert response.is_closed
        assert isinstance(response.elapsed, timedelta)
        response.stream = ByteChunks([b"middleware replacement"])

    async def async_hook(response: Any) -> None:
        hook(response)

    def check_failure(caught: InfrastructureError, closed: InfrastructureError) -> None:
        assert caught is not closed
        assert str(caught) == str(closed)
        assert str(message) in str(caught)
        assert caught.__cause__ is closed.__cause__ is None
        if row["name"] == "save-failure":
            assert "OSError: full disk" in str(caught)
        elif message == "UTF-8":
            assert "UnicodeDecodeError" in str(caught)

    async def send_async() -> Any:
        native = http.AsyncClient(transport=transport, event_hooks={"response": [async_hook]})
        response = await native.send(native.build_request("GET", URL), stream=True)
        if handoff:
            assert await response.aread() == body
        if message is None:
            await native.aclose()
        else:
            with pytest.raises(InfrastructureError) as caught:
                await native.get(URL + "/later")
            with pytest.raises(InfrastructureError) as closed:
                await native.aclose()
            check_failure(caught.value, closed.value)
        return response

    def send_sync() -> Any:
        native = http.Client(transport=transport, event_hooks={"response": [hook]})
        response = native.send(native.build_request("GET", URL), stream=True)
        if handoff:
            assert response.read() == body
        if message is None:
            native.close()
        else:
            with pytest.raises(InfrastructureError) as caught:
                native.get(URL + "/later")
            with pytest.raises(InfrastructureError) as closed:
                native.close()
            check_failure(caught.value, closed.value)
        return response

    live = asyncio.run(send_async()) if asynchronous else send_sync()
    assert type(live) is http.Response
    assert b"".join(live.iter_bytes(chunk_size=4)) == body
    if skipped:
        assert events == ["hook"]
        assert rows == []
    elif message is None:
        assert events == ["save", "hook"]
        assert rows[0]["responses"] == [{"status": 202, "body": {"ok": 1}}]
    elif row["name"] == "save-failure":
        assert events == ["save", "hook"]
    else:
        assert events == ["hook"]
        assert rows == []
    assert stream.closes == (0 if cached else 1)


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize(
    ("media", "payload", "diagnostic"),
    [
        ("text/event-stream", b"a" * 4096, "decoded-response cap"),
        ("text/event-stream", b"\xff" + b"a" * 4096, "UnicodeDecodeError"),
        ("application/json", b"{" + b" " * 4096, "JSONDecodeError"),
    ],
)
def test_capture_failure_does_not_hold_live_body(
    family: str, media: str, payload: bytes, diagnostic: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    http, adapter = native_backend(family)
    if diagnostic.endswith("cap"):
        monkeypatch.setattr(_state, "MAX_STREAM_BYTES", 1024)
    rows: Cassette = []
    transport = adapter.recording_transport(
        http.MockTransport(
            lambda _: http.Response(
                200, headers={"content-type": media}, stream=ByteChunks([payload])
            )
        ),
        rows,
    )
    live = transport.handle_request(http.Request("GET", URL))
    assert live.read() == payload
    ref = weakref.ref(live)
    del live
    gc.collect()
    assert ref() is None
    with pytest.raises(InfrastructureError, match=diagnostic) as caught:
        transport.close()
    assert caught.value.__cause__ is None
    assert len(str(caught.value)) < 512
    assert rows == []


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize(
    ("switch", "media"),
    [
        ("decoded", "text/event-stream"),
        ("raw", "text/event-stream"),
        ("UTF-8", "text/event-stream"),
        ("UTF-8", "application/json"),
    ],
)
def test_stops_capture_at_the_first_bad_chunk(
    family: str, switch: str, media: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    http, adapter = native_backend(family)
    monkeypatch.setattr(_state, "MAX_STREAM_BYTES", 8)
    if switch == "raw":
        monkeypatch.setattr(_state, "MAX_RAW_STREAM_BYTES", 8)
    prefix = b"\xff" if switch == "UTF-8" else b"x" * 9
    tail = b"ok"
    rows: Cassette = []
    calls = 0

    async def run() -> None:
        offered = asyncio.Event()
        release = asyncio.Event()

        class Source(ByteChunks):
            async def __aiter__(self) -> AsyncIterator[bytes]:
                offered.set()
                yield prefix
                await release.wait()
                yield tail

        source = Source([])

        def upstream(_: Any) -> Any:
            nonlocal calls
            calls += 1
            if calls != 1:
                return http.Response(200, json="unexpected upstream call")
            return http.Response(200, headers={"content-type": media}, stream=source)

        recorder = adapter.recording_transport(http.MockTransport(upstream), rows)
        first = asyncio.create_task(recorder.handle_async_request(http.Request("GET", URL)))
        await offered.wait()
        try:
            with pytest.raises(InfrastructureError, match=switch):
                await recorder.handle_async_request(http.Request("GET", URL + "/later"))
            assert first.done(), "recorder still reading after capture failed"
        finally:
            release.set()
            response = await first
        assert [chunk async for chunk in response.aiter_raw()] == [prefix, tail]
        assert source.closes == 1
        with pytest.raises(InfrastructureError, match=switch):
            await recorder.aclose()

    asyncio.run(run())
    assert calls == 1
    assert rows == []


@pytest.mark.parametrize("family", FAMILIES)
def test_fragmented_json_capture_does_not_retain_decoded_fragments(family: str) -> None:
    http, adapter = native_backend(family)
    char = "\u0100"
    count = 32_768
    text = char * count
    reply = f'"{text}"'.encode()

    def measure(parts: list[bytes]) -> int:
        rows: Cassette = []
        retained: int | None = None

        class Source(ByteChunks):
            def __iter__(self) -> Iterator[bytes]:
                nonlocal retained
                yield from super().__iter__()
                # The recorder has fed the last chunk, but cannot release capture until EOF.
                after = tracemalloc.take_snapshot()
                retained = sum(stat.size_diff for stat in after.compare_to(before, "filename"))

        upstream = http.MockTransport(
            lambda _: http.Response(
                200, headers={"content-type": "application/json"}, stream=Source(parts)
            )
        )
        recorder = adapter.recording_transport(upstream, rows)
        request = http.Request("GET", URL)
        was_tracing = tracemalloc.is_tracing()
        if not was_tracing:
            tracemalloc.start()
        try:
            before = tracemalloc.take_snapshot()
            response = recorder.handle_request(request)
        finally:
            if not was_tracing:
                tracemalloc.stop()
        recorder.close()
        assert response.content == reply
        assert rows[0]["responses"] == [{"status": 200, "body": text}]
        assert retained is not None
        return retained

    contiguous = measure([reply])
    fragmented = measure([b'"', *repeat(char.encode(), count), b'"'])
    # The wire deque adds references on fragmented reads, but not decoded strings.
    assert fragmented - contiguous < 8 * len(reply), (fragmented, contiguous)


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("phase", ["save", "response close"])
def test_retained_failure_does_not_keep_callback_or_response_alive(family: str, phase: str) -> None:
    http, adapter = native_backend(family)
    refs: list[weakref.ReferenceType[Any]] = []

    class Payload:
        pass

    def save(_: Cassette) -> None:
        payload = Payload()
        refs.append(weakref.ref(payload))
        raise OSError("failure: " + "x" * 65_536)

    class Source(ByteChunks):
        def close(self) -> None:
            if phase == "response close":
                raise OSError("failure: " + "x" * 65_536)

    recorder = adapter.recording_transport(
        http.MockTransport(
            lambda _: http.Response(
                200, headers={"content-type": "application/json"}, stream=Source([b"42"])
            )
        ),
        [],
        save=save if phase == "save" else None,
    )
    reply = recorder.handle_request(http.Request("GET", URL))
    assert reply.json() == 42
    refs.append(weakref.ref(reply))
    del reply
    gc.collect()
    assert all(ref() is None for ref in refs)
    with pytest.raises(InfrastructureError, match="OSError: failure") as caught:
        recorder.close()
    assert len(str(caught.value)) < 512
    assert caught.value.__cause__ is None


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("fails", [False, True])
def test_native_save_is_inline_and_aclose_does_not_wait(family: str, *, fails: bool) -> None:
    http, adapter = native_backend(family)

    async def run() -> None:
        saving = asyncio.Event()
        release = asyncio.Event()
        closed = asyncio.Event()

        async def save(_: Cassette) -> None:
            saving.set()
            assert asyncio.current_task() is call
            await release.wait()
            if fails:
                raise OSError("disk full")

        upstream = http.MockTransport(lambda _: http.Response(200, json="live"))

        async def close_upstream() -> None:
            closed.set()

        upstream.aclose = close_upstream
        recorder = adapter.recording_transport(upstream, [], save=save)
        call = asyncio.create_task(recorder.handle_async_request(http.Request("GET", URL)))
        await saving.wait()
        shutdown = asyncio.create_task(recorder.aclose())
        try:
            await asyncio.wait_for(asyncio.shield(shutdown), 1)
            assert closed.is_set()
            assert not call.done()
        finally:
            release.set()
            assert (await call).json() == "live"
            await asyncio.gather(shutdown, return_exceptions=True)
        if fails:
            with pytest.raises(InfrastructureError, match="disk full"):
                await recorder.aclose()

    asyncio.run(run())


@pytest.mark.parametrize("family", FAMILIES)
def test_awaitable_save_can_close_its_own_transport(family: str) -> None:
    http, adapter = native_backend(family)

    async def run() -> None:
        closed = asyncio.Event()
        upstream = http.MockTransport(lambda _: http.Response(200, json="live"))

        async def close_upstream() -> None:
            closed.set()

        upstream.aclose = close_upstream
        recorder: Any = adapter.recording_transport(
            upstream, [], save=lambda _: asyncio.create_task(recorder.aclose())
        )
        request = http.Request("GET", URL)
        assert (await asyncio.wait_for(recorder.handle_async_request(request), 1)).json() == "live"
        assert closed.is_set()

    asyncio.run(run())


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("method", ["HEAD", "GET"])
@pytest.mark.parametrize("asynchronous", [False, True])
def test_bodiless_json_does_not_poison_the_recorder(
    family: str, method: str, *, asynchronous: bool
) -> None:
    http, adapter = native_backend(family)
    rows: Cassette = []
    saves: list[int] = []

    def upstream(request: Any) -> Any:
        if request.url.path == "/stream":
            headers = {"content-type": "application/json"}
            if method == "HEAD":
                headers["content-length"] = "2048"
            return http.Response(200, headers=headers)
        return http.Response(200, json="live")

    recorder = adapter.recording_transport(
        http.MockTransport(upstream), rows, save=lambda cassette: saves.append(len(cassette))
    )

    async def run() -> None:
        assert (await recorder.handle_async_request(http.Request(method, URL))).content == b""
        response = await recorder.handle_async_request(http.Request("GET", URL + "/later"))
        assert response.json() == "live"
        await recorder.aclose()

    if asynchronous:
        asyncio.run(run())
    else:
        assert recorder.handle_request(http.Request(method, URL)).content == b""
        assert recorder.handle_request(http.Request("GET", URL + "/later")).json() == "live"
        recorder.close()
    assert len(rows) == 1
    assert saves == [1]
