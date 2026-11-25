"""Stream chunks reach the caller before save; incomplete streams never enter the cassette."""

from __future__ import annotations

import asyncio
import gzip
from collections.abc import AsyncIterator, Iterator

import httpx
import pytest

from python.replay.tests.test_fixtures import ByteChunks
from trialkit.core import InfrastructureError
from trialkit.replay import Cassette
from trialkit.replay.httpx import recording_transport, replay_transport

URL = "https://model.test/v1/stream"
CHUNKS = [b"\xef\xbb\xbfdata: ", b"\xc3", b"\xa9\n\n", b"data: [DONE]\n\n"]


@pytest.mark.parametrize(
    "content_type",
    ["text/event-stream", "application/x-ndjson", "application/ndjson", "application/json-seq"],
)
@pytest.mark.parametrize("asynchronous", [False, True])
def test_streams_replay_exact_bytes_and_save_only_at_the_end(
    content_type: str, *, asynchronous: bool
) -> None:
    cassette: Cassette = []
    saved: list[int] = []
    stream = ByteChunks(CHUNKS)
    upstream = httpx.MockTransport(
        lambda _: httpx.Response(
            202, stream=stream, headers={"content-type": content_type, "x-id": "live"}
        )
    )
    transport = recording_transport(upstream, cassette, save=lambda rows: saved.append(len(rows)))

    def sync() -> None:
        with httpx.Client(transport=transport) as client, client.stream("GET", URL) as response:
            iterator = response.iter_raw()
            assert next(iterator) == CHUNKS[0]
            assert cassette == []
            assert saved == []
            assert b"".join(iterator) == b"".join(CHUNKS[1:])
            assert saved == [1]
            assert response.status_code == 202
            assert response.headers["x-id"] == "live"
        assert stream.closed
        with httpx.Client(transport=replay_transport(cassette)) as client:
            assert client.get(URL).content == b"".join(CHUNKS)

    async def asynchronous_call() -> None:
        async with (
            httpx.AsyncClient(transport=transport) as client,
            client.stream("GET", URL) as response,
        ):
            iterator = response.aiter_raw()
            assert await anext(iterator) == CHUNKS[0]
            assert cassette == []
            assert saved == []
            assert b"".join([chunk async for chunk in iterator]) == b"".join(CHUNKS[1:])
            assert saved == [1]
        assert stream.closed
        async with httpx.AsyncClient(transport=replay_transport(cassette)) as client:
            assert (await client.get(URL)).content == b"".join(CHUNKS)

    if asynchronous:
        asyncio.run(asynchronous_call())
    else:
        sync()
    assert cassette[0]["responses"] == [
        {
            "status": 202,
            "headers": {"content-type": content_type},
            "chunks": ["\ufeffdata: ", "", "é\n\n", "data: [DONE]\n\n"],
        }
    ]


@pytest.mark.parametrize("asynchronous", [False, True])
def test_save_failures_reject_the_final_read_not_an_earlier_chunk(*, asynchronous: bool) -> None:
    cassette: Cassette = []
    stream = ByteChunks([b"first", b"second"])
    failure = OSError("save failed")

    def save(rows: Cassette) -> None:
        raise failure

    upstream = httpx.MockTransport(
        lambda _: httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=stream)
    )
    transport = recording_transport(upstream, cassette, save=save)

    def sync() -> None:
        with httpx.Client(transport=transport) as client, client.stream("GET", URL) as response:
            iterator = response.iter_raw()
            assert next(iterator) == b"first"
            assert next(iterator) == b"second"
            with pytest.raises(InfrastructureError, match="cannot save cassette") as caught:
                next(iterator)
            assert caught.value.__cause__ is failure

    async def async_call() -> None:
        async with (
            httpx.AsyncClient(transport=transport) as client,
            client.stream("GET", URL) as response,
        ):
            iterator = response.aiter_raw()
            assert await anext(iterator) == b"first"
            assert await anext(iterator) == b"second"
            with pytest.raises(InfrastructureError, match="cannot save cassette") as caught:
                await anext(iterator)
            assert caught.value.__cause__ is failure

    if asynchronous:
        asyncio.run(async_call())
    else:
        sync()
    assert len(cassette) == 1
    assert stream.closed


@pytest.mark.parametrize("kind", ["close", "decode", "upstream"])
def test_closed_stream_drains_but_failed_stream_records_nothing(kind: str) -> None:
    class Stream(ByteChunks):
        def __iter__(self) -> Iterator[bytes]:
            yield b"first"
            if kind == "upstream":
                raise httpx.ReadError("cut off")
            yield b"\xff" if kind == "decode" else b"second"

    cassette: Cassette = []
    stream = Stream([])
    upstream = httpx.MockTransport(
        lambda _: httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=stream)
    )
    with (
        httpx.Client(transport=recording_transport(upstream, cassette)) as client,
        client.stream("GET", URL) as response,
    ):
        iterator = response.iter_raw()
        assert next(iterator) == b"first"
        if kind != "close":
            with pytest.raises((httpx.ReadError, UnicodeDecodeError)):
                list(iterator)
    if kind == "close":
        assert cassette[0]["responses"] == [
            {
                "status": 200,
                "headers": {"content-type": "text/event-stream"},
                "chunks": ["first", "second"],
            }
        ]
    else:
        assert cassette == []
    assert stream.closed


@pytest.mark.parametrize("asynchronous", [False, True])
def test_compressed_stream_is_recorded_after_http_content_decoding(*, asynchronous: bool) -> None:
    body = "data: 二\n\ndata: [DONE]\n\n".encode()
    compressed = gzip.compress(body)
    cassette: Cassette = []
    upstream = httpx.MockTransport(
        lambda _: httpx.Response(
            200,
            headers={"content-type": "text/event-stream", "content-encoding": "gzip"},
            stream=ByteChunks([compressed[:10], compressed[10:]]),
        )
    )
    transport = recording_transport(upstream, cassette)

    async def run() -> None:
        async with httpx.AsyncClient(transport=transport) as client:
            assert (await client.get(URL)).content == body
        async with httpx.AsyncClient(transport=replay_transport(cassette)) as client:
            assert (await client.get(URL)).content == body

    if asynchronous:
        asyncio.run(run())
    else:
        with httpx.Client(transport=transport) as client:
            assert client.get(URL).content == body
        with httpx.Client(transport=replay_transport(cassette)) as client:
            assert client.get(URL).content == body


def test_async_save_is_awaited_and_cancellation_stores_nothing() -> None:
    async def run() -> None:
        saved: list[str] = []
        cassette: Cassette = []

        async def save(rows: Cassette) -> None:
            saved.append("saved")

        transport = recording_transport(
            httpx.MockTransport(
                lambda _: httpx.Response(
                    200, headers={"content-type": "text/event-stream"}, stream=ByteChunks([b"done"])
                )
            ),
            cassette,
            save=save,
        )
        async with httpx.AsyncClient(transport=transport) as client:
            assert (await client.get(URL)).content == b"done"
            assert saved == ["saved"]

        started = asyncio.Event()

        class Blocked(httpx.AsyncByteStream):
            async def __aiter__(self) -> AsyncIterator[bytes]:
                yield b"first"
                started.set()
                await asyncio.Event().wait()

        empty: Cassette = []
        upstream = httpx.MockTransport(
            lambda _: httpx.Response(
                200, headers={"content-type": "text/event-stream"}, stream=Blocked()
            )
        )
        async with httpx.AsyncClient(transport=recording_transport(upstream, empty)) as client:
            task = asyncio.create_task(client.get(URL))
            await started.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        assert empty == []

    asyncio.run(run())
