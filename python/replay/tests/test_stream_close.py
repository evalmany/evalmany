"""Recording saves upstream trailers before the caller reads; replay keeps the saved chunks."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from evalmany.replay import Cassette
from python.replay.tests.support import FAMILIES, ByteChunks, native_backend

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/replay/stream-close.json").read_text(
        "utf-8"
    )
)
CHUNKS = [chunk.encode() for chunk in FIXTURE["chunks"]]
PREFIX = b"".join(CHUNKS[: FIXTURE["closeAfter"]])


@pytest.mark.parametrize("name", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
def test_recording_keeps_trailers_and_replay_keeps_chunks(name: str, *, asynchronous: bool) -> None:
    http, adapter = native_backend(name)
    cassette: Cassette = []
    saved: list[int] = []
    stream = ByteChunks(CHUNKS)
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
            assert response.content == b"".join(CHUNKS)
            assert saved == [1]
            assert stream.closes == 1
            assert next(response.iter_bytes(chunk_size=len(PREFIX))) == PREFIX
        with (
            http.Client(transport=adapter.replay_transport(cassette)) as client,
            client.stream("GET", FIXTURE["url"]) as replayed,
        ):
            assert not replayed.is_stream_consumed
            assert list(replayed.iter_raw()) == CHUNKS

    async def async_call() -> None:
        async with (
            http.AsyncClient(transport=transport) as client,
            client.stream("GET", FIXTURE["url"]) as response,
        ):
            assert response.content == b"".join(CHUNKS)
            assert saved == [1]
            assert stream.closes == 1
            assert await anext(response.aiter_bytes(chunk_size=len(PREFIX))) == PREFIX
        async with (
            http.AsyncClient(transport=adapter.replay_transport(cassette)) as client,
            client.stream("GET", FIXTURE["url"]) as replayed,
        ):
            assert not replayed.is_stream_consumed
            assert [chunk async for chunk in replayed.aiter_raw()] == CHUNKS

    if asynchronous:
        asyncio.run(async_call())
    else:
        sync()
    assert saved == [1]
    assert cassette[0]["responses"] == [
        {
            "status": 200,
            "headers": {"content-type": FIXTURE["contentType"]},
            "chunks": FIXTURE["chunks"],
        }
    ]
