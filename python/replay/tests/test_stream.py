"""Native streams are validated and saved before delivery, and replay exact UTF-8 bytes."""

from __future__ import annotations

import asyncio
import gzip
import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import httpx
import pytest

from evalmany.core import InfrastructureError
from evalmany.replay import Cassette
from evalmany.replay.httpx import recording_transport, replay_transport
from python.replay.tests.support import ByteChunks

URL = "https://model.test/v1/stream"
STREAMS = {
    row["name"]: row
    for row in json.loads(
        (Path(__file__).parents[3] / "spec/fixtures/replay/utf8.json").read_bytes()
    )["streams"]
}


@pytest.mark.parametrize(
    ("content_type", "row"),
    [
        *(
            (media, STREAMS["split-with-bom"])
            for media in (
                "text/event-stream",
                "application/x-ndjson",
                "application/ndjson",
                "application/json-seq",
            )
        ),
        pytest.param("text/event-stream", STREAMS["split"], id="split"),
        pytest.param("text/event-stream", STREAMS["empty"], id="empty"),
        pytest.param("text/event-stream", STREAMS["truncated"], id="truncated"),
    ],
)
@pytest.mark.parametrize("asynchronous", [False, True])
def test_streams_replay_exact_bytes_and_save_before_delivery(
    content_type: str, row: dict[str, Any], *, asynchronous: bool
) -> None:
    cassette: Cassette = []
    saved: list[int] = []
    chunks = [b""] * row.get("emptyChunkCount", 0)
    chunks.extend(bytes.fromhex(chunk) for chunk in row["hexChunks"])
    text_chunks = row["textChunks"]
    stream = ByteChunks(chunks)
    upstream = httpx.MockTransport(
        lambda _: httpx.Response(
            202, stream=stream, headers={"content-type": content_type, "x-id": "live"}
        )
    )
    transport = recording_transport(upstream, cassette, save=lambda rows: saved.append(len(rows)))

    def check(response: httpx.Response) -> None:
        assert response.content == b"".join(chunks)
        assert response.status_code == 202
        assert response.headers["x-id"] == "live"
        assert saved == [1]
        assert stream.closes == 1

    def sync() -> None:
        client = httpx.Client(transport=transport)
        request = client.build_request("GET", URL)
        live = client.send(request, stream=True)
        if text_chunks is None:
            assert live.read() == b"".join(chunks)
            with pytest.raises(InfrastructureError, match="not UTF-8") as caught:
                client.close()
            assert "UnicodeDecodeError" in str(caught.value)
            return
        check(live)
        client.close()
        with httpx.Client(transport=replay_transport(cassette)) as client:
            assert client.get(URL).content == b"".join(chunks)

    async def asynchronous_call() -> None:
        client = httpx.AsyncClient(transport=transport)
        request = client.build_request("GET", URL)
        live = await client.send(request, stream=True)
        if text_chunks is None:
            assert await live.aread() == b"".join(chunks)
            with pytest.raises(InfrastructureError, match="not UTF-8") as caught:
                await client.aclose()
            assert "UnicodeDecodeError" in str(caught.value)
            return
        check(live)
        await client.aclose()
        async with httpx.AsyncClient(transport=replay_transport(cassette)) as client:
            assert (await client.get(URL)).content == b"".join(chunks)

    if asynchronous:
        asyncio.run(asynchronous_call())
    else:
        sync()
    assert stream.closes == 1
    if text_chunks is None:
        assert cassette == []
        assert saved == []
        return
    assert cassette[0]["responses"] == [
        {
            "status": 202,
            "headers": {"content-type": content_type},
            "chunks": text_chunks,
        }
    ]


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
