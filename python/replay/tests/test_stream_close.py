"""Shared early-close bytes and fixed recording bounds, through both native client families."""

from __future__ import annotations

import asyncio
import importlib
import json
import threading
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from time import monotonic as real_monotonic

import httpx2
import pytest

from python.replay.tests.test_fixtures import ByteChunks
from trialkit.core import InfrastructureError
from trialkit.replay import Cassette
from trialkit.replay._transport import RecordingStream

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/replay/stream-close.json").read_text(
        "utf-8"
    )
)
CHUNKS = [chunk.encode() for chunk in FIXTURE["chunks"]]
# Scheduling and cleanup guards fit within pytest's 300 s test safety net.
SCHEDULING_GUARD_SECONDS = 120


class Chunks(ByteChunks, httpx2.SyncByteStream, httpx2.AsyncByteStream):
    """The existing byte fixture also implements HTTPX2's concrete stream interfaces."""


class Endless(Chunks):
    def __init__(self) -> None:
        super().__init__([])
        self.reads = 0
        self.chunk = b"x" * (64 * 1024)

    def __iter__(self) -> Iterator[bytes]:
        self.reads += 1
        yield CHUNKS[0]
        while True:
            self.reads += 1
            yield self.chunk

    async def __aiter__(self) -> AsyncIterator[bytes]:
        self.reads += 1
        yield CHUNKS[0]
        while True:
            self.reads += 1
            yield self.chunk


@pytest.mark.parametrize("name", ["httpx", "httpx2"])
@pytest.mark.parametrize("asynchronous", [False, True])
def test_close_after_done_records_trailing_bytes_without_delivering_them(
    name: str, *, asynchronous: bool
) -> None:
    http = importlib.import_module(name)
    adapter = importlib.import_module(f"trialkit.replay.{name}")
    cassette: Cassette = []
    saved: list[int] = []
    stream = Chunks(CHUNKS)
    transport = adapter.recording_transport(
        http.MockTransport(
            lambda _: http.Response(
                200, headers={"content-type": FIXTURE["contentType"]}, stream=stream
            )
        ),
        cassette,
        save=lambda _: saved.append(1),
    )

    def sync() -> None:
        with (
            http.Client(transport=transport) as client,
            client.stream("GET", FIXTURE["url"]) as response,
        ):
            reader = response.iter_raw()
            seen = [next(reader) for _ in range(FIXTURE["closeAfter"])]
            assert seen == CHUNKS[: FIXTURE["closeAfter"]]
            assert cassette == []
        with http.Client(transport=adapter.replay_transport(cassette)) as client:
            assert client.get(FIXTURE["url"]).content == b"".join(CHUNKS)

    async def async_call() -> None:
        async with (
            http.AsyncClient(transport=transport) as client,
            client.stream("GET", FIXTURE["url"]) as response,
        ):
            reader = response.aiter_raw()
            seen = [await anext(reader) for _ in range(FIXTURE["closeAfter"])]
            assert seen == CHUNKS[: FIXTURE["closeAfter"]]
            assert cassette == []
        async with http.AsyncClient(transport=adapter.replay_transport(cassette)) as client:
            assert (await client.get(FIXTURE["url"])).content == b"".join(CHUNKS)

    if asynchronous:
        asyncio.run(async_call())
    else:
        sync()
    assert saved == [1]
    assert stream.closed


@pytest.mark.parametrize("name", ["httpx", "httpx2"])
@pytest.mark.parametrize("asynchronous", [False, True])
def test_endless_stream_close_hits_shared_decoded_byte_cap_and_saves_nothing(
    name: str, *, asynchronous: bool
) -> None:
    http = importlib.import_module(name)
    adapter = importlib.import_module(f"trialkit.replay.{name}")
    cassette: Cassette = []
    saved: list[int] = []
    stream = Endless()
    transport = adapter.recording_transport(
        http.MockTransport(
            lambda _: http.Response(
                200, headers={"content-type": FIXTURE["contentType"]}, stream=stream
            )
        ),
        cassette,
        save=lambda _: saved.append(1),
    )

    def sync() -> None:
        with (
            http.Client(transport=transport, timeout=None) as client,
            client.stream("GET", FIXTURE["url"]) as response,
        ):
            reader = response.iter_raw()
            assert next(reader) == CHUNKS[0]
            with pytest.raises(
                InfrastructureError, match=r"16 MiB decoded-response cap.*cassette was not saved"
            ):
                response.close()

    async def async_call() -> None:
        async with (
            http.AsyncClient(transport=transport, timeout=None) as client,
            client.stream("GET", FIXTURE["url"]) as response,
        ):
            reader = response.aiter_raw()
            assert await anext(reader) == CHUNKS[0]
            with pytest.raises(
                InfrastructureError, match=r"16 MiB decoded-response cap.*cassette was not saved"
            ):
                await response.aclose()

    if asynchronous:
        asyncio.run(async_call())
    else:
        sync()
    assert cassette == []
    assert saved == []
    assert stream.closed
    expected = FIXTURE["maxDecodedBytes"] // len(stream.chunk)
    assert expected <= stream.reads <= expected + 2


@pytest.mark.parametrize("name", ["httpx", "httpx2"])
def test_request_read_timeout_shortens_async_close_drain(name: str) -> None:
    http = importlib.import_module(name)
    adapter = importlib.import_module(f"trialkit.replay.{name}")
    cassette: Cassette = []

    class Blocked(Chunks):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield CHUNKS[0]
            await asyncio.Event().wait()

    stream = Blocked([])
    transport = adapter.recording_transport(
        http.MockTransport(
            lambda _: http.Response(
                200, headers={"content-type": FIXTURE["contentType"]}, stream=stream
            )
        ),
        cassette,
    )

    async def run() -> None:
        async with (
            http.AsyncClient(transport=transport, timeout=0.01) as client,
            client.stream("GET", FIXTURE["url"]) as response,
        ):
            reader = response.aiter_raw()
            assert await anext(reader) == CHUNKS[0]
            with pytest.raises(
                InfrastructureError, match=r"request read-timeout cap.*cassette was not saved"
            ):
                await response.aclose()

    asyncio.run(asyncio.wait_for(run(), timeout=SCHEDULING_GUARD_SECONDS))
    assert cassette == []
    assert stream.closed


@pytest.mark.parametrize("name", ["httpx", "httpx2"])
def test_shared_thirty_second_close_cap(name: str, monkeypatch: pytest.MonkeyPatch) -> None:
    http = importlib.import_module(name)
    adapter = importlib.import_module(f"trialkit.replay.{name}")
    assert (
        FIXTURE["maxDrainSeconds"]
        == importlib.import_module("trialkit.replay._transport").MAX_DRAIN_SECONDS
    )
    cassette: Cassette = []
    stream = Endless()
    clock = 0.0

    def monotonic() -> float:
        nonlocal clock
        clock += float(FIXTURE["maxDrainSeconds"]) + 1
        return clock

    transport = adapter.recording_transport(
        http.MockTransport(
            lambda _: http.Response(
                200, headers={"content-type": FIXTURE["contentType"]}, stream=stream
            )
        ),
        cassette,
    )
    with (
        http.Client(transport=transport, timeout=None) as client,
        client.stream("GET", FIXTURE["url"]) as response,
    ):
        reader = response.iter_raw()
        assert next(reader) == CHUNKS[0]
        monkeypatch.setattr("trialkit.replay._transport.time.monotonic", monotonic)
        with pytest.raises(
            InfrastructureError, match=r"30 s early-close drain cap.*cassette was not saved"
        ):
            response.close()
    assert stream.reads == 1
    assert cassette == []
    assert stream.closed


@pytest.mark.parametrize("name", ["httpx", "httpx2"])
def test_consumer_cleanup_cancellation_does_not_abort_the_request_drain(name: str) -> None:
    http = importlib.import_module(name)
    adapter = importlib.import_module(f"trialkit.replay.{name}")

    async def run() -> None:
        started = asyncio.Event()
        release = asyncio.Event()

        class Deferred(Chunks):
            async def __aiter__(self) -> AsyncIterator[bytes]:
                for chunk in CHUNKS[: FIXTURE["closeAfter"]]:
                    yield chunk
                started.set()
                await release.wait()
                for chunk in CHUNKS[FIXTURE["closeAfter"] :]:
                    yield chunk

        stream = Deferred([])
        cassette: Cassette = []
        transport = adapter.recording_transport(
            http.MockTransport(
                lambda _: http.Response(
                    200, headers={"content-type": FIXTURE["contentType"]}, stream=stream
                )
            ),
            cassette,
        )
        async with http.AsyncClient(transport=transport) as client:
            async with client.stream("GET", FIXTURE["url"]) as response:
                reader = response.aiter_raw()
                for expected in CHUNKS[: FIXTURE["closeAfter"]]:
                    assert await anext(reader) == expected

                async def cleanup_read() -> None:
                    await anext(aiter(response.stream))

                cleanup = asyncio.create_task(cleanup_read())
                await started.wait()
                cleanup.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await cleanup
                release.set()
            assert stream.closed
            assert cassette[0]["responses"] == [
                {
                    "status": 200,
                    "headers": {"content-type": FIXTURE["contentType"]},
                    "chunks": FIXTURE["chunks"],
                }
            ]

    asyncio.run(run())


@pytest.mark.parametrize("name", ["httpx", "httpx2"])
def test_sync_deadline_closes_and_joins_the_drain_worker_without_recording_a_late_chunk(
    name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    http = importlib.import_module(name)
    adapter = importlib.import_module(f"trialkit.replay.{name}")
    waiting = threading.Event()
    release = threading.Event()
    workers: list[threading.Thread] = []
    captured: list[bytes] = []
    cassette: Cassette = []
    saved: list[int] = []
    original_chunk = RecordingStream._chunk
    started_at: float | None = None

    def clock() -> float:
        return 0.0 if started_at is None else real_monotonic() - started_at

    class Blocked(Chunks):
        def __iter__(self) -> Iterator[bytes]:
            nonlocal started_at
            yield CHUNKS[0]
            started_at = real_monotonic()
            waiting.set()
            release.wait()
            yield b"late-after-deadline"

        def close(self) -> None:
            super().close()
            release.set()

    class ObservedThread(threading.Thread):
        def start(self) -> None:
            workers.append(self)
            super().start()
            assert waiting.wait(SCHEDULING_GUARD_SECONDS), (
                "the fake upstream did not reach its blocking read"
            )

    def capture(recording: RecordingStream, chunk: bytes) -> None:
        original_chunk(recording, chunk)
        captured.append(chunk)

    monkeypatch.setattr("trialkit.replay._transport.MAX_DRAIN_SECONDS", 0.01)
    monkeypatch.setattr("trialkit.replay._transport.Thread", ObservedThread)
    monkeypatch.setattr("trialkit.replay._transport.time.monotonic", clock)
    monkeypatch.setattr(RecordingStream, "_chunk", capture)
    stream = Blocked([])
    transport = adapter.recording_transport(
        http.MockTransport(
            lambda _: http.Response(
                200, headers={"content-type": FIXTURE["contentType"]}, stream=stream
            )
        ),
        cassette,
        save=lambda _: saved.append(1),
    )
    with (
        http.Client(transport=transport, timeout=None) as client,
        client.stream("GET", FIXTURE["url"]) as response,
    ):
        reader = response.iter_raw()
        assert next(reader) == CHUNKS[0]
        with pytest.raises(InfrastructureError, match=r"drain cap.*cassette was not saved"):
            response.close()
    assert len(workers) == 1
    workers[0].join(timeout=SCHEDULING_GUARD_SECONDS)
    assert not workers[0].is_alive()
    assert release.is_set()
    assert stream.closed
    assert captured == [CHUNKS[0]]
    assert cassette == []
    assert saved == []


@pytest.mark.parametrize("name", ["httpx", "httpx2"])
@pytest.mark.parametrize("blocked_close", [False, True])
def test_async_close_does_not_await_cancellation_resistant_tasks_past_cleanup_grace(
    name: str, monkeypatch: pytest.MonkeyPatch, *, blocked_close: bool
) -> None:
    http = importlib.import_module(name)
    adapter = importlib.import_module(f"trialkit.replay.{name}")
    monkeypatch.setattr("trialkit.replay._transport.MAX_DRAIN_SECONDS", 0.01)
    monkeypatch.setattr("trialkit.replay._transport._CLOSE_GRACE_SECONDS", 0.01)

    async def run() -> None:
        reading = asyncio.Event()
        cancelled = asyncio.Event()
        release = asyncio.Event()
        read_finished = asyncio.Event()
        close_finished = asyncio.Event()
        grace_expired = asyncio.Event()
        live_reads: list[asyncio.Task[object]] = []
        real_wait = asyncio.wait

        async def observe_grace(
            tasks: tuple[asyncio.Task[None], ...], *, timeout: float
        ) -> tuple[set[asyncio.Task[None]], set[asyncio.Task[None]]]:
            assert timeout == 0.01
            result = await real_wait(tasks, timeout=timeout)
            assert not result[0]
            grace_expired.set()
            return result

        monkeypatch.setattr("trialkit.replay._transport.asyncio.wait", observe_grace)
        events: list[str] = []
        cassette: Cassette = []
        saved: list[int] = []

        class Uncooperative(Chunks):
            async def __aiter__(self) -> AsyncIterator[bytes]:
                yield CHUNKS[0]
                read = asyncio.current_task()
                assert read is not None
                live_reads.append(read)
                reading.set()
                try:
                    while not release.is_set():
                        try:
                            await release.wait()
                        except asyncio.CancelledError:
                            events.append("read cancelled")
                            cancelled.set()
                finally:
                    read_finished.set()
                yield b"late-after-deadline"

            async def aclose(self) -> None:
                events.append("close upstream")
                while blocked_close and not release.is_set():
                    try:
                        await release.wait()
                    except asyncio.CancelledError:
                        events.append("close cancelled")
                await super().aclose()
                close_finished.set()

        stream = Uncooperative([])
        transport = adapter.recording_transport(
            http.MockTransport(
                lambda _: http.Response(
                    200, headers={"content-type": FIXTURE["contentType"]}, stream=stream
                )
            ),
            cassette,
            save=lambda _: saved.append(1),
        )
        async with (
            http.AsyncClient(transport=transport, timeout=None) as client,
            client.stream("GET", FIXTURE["url"]) as response,
        ):
            reader = response.aiter_raw()
            assert await anext(reader) == CHUNKS[0]
            closing = asyncio.create_task(response.aclose())
            try:
                await reading.wait()
                # This tests the real deadline. Events hold cleanup open; there are no sleeps.
                done, _ = await real_wait((closing,), timeout=SCHEDULING_GUARD_SECONDS)
                assert closing in done, "close waited without a bound for cancelled cleanup"
                with pytest.raises(InfrastructureError, match=r"drain cap.*cassette was not saved"):
                    await closing
                assert events[0] == "close upstream"
                assert cancelled.is_set()
                assert grace_expired.is_set()
                assert len(live_reads) == 1
                assert not live_reads[0].done()
                assert cassette == []
                assert saved == []
            finally:
                # Release only our fake for test cleanup. This is not a loop-shutdown guarantee.
                release.set()
                await asyncio.gather(closing, return_exceptions=True)
                await read_finished.wait()
                await close_finished.wait()
            assert stream.closed
            assert cassette == []
            assert saved == []

    asyncio.run(run())
