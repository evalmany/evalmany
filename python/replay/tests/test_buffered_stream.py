"""A transport that already read a one-shot stream must not erase its cached body."""

from __future__ import annotations

import asyncio
import gzip
import importlib
from typing import Any, cast

import httpx
import httpx2
import pytest

from trialkit.replay import Cassette
from trialkit.replay._types import _StreamResponse


@pytest.mark.parametrize("family", ["httpx", "httpx2"])
@pytest.mark.parametrize("compressed", [False, True])
@pytest.mark.parametrize("asynchronous", [False, True])
def test_pre_read_stream_retains_live_and_replayed_bytes(
    family: str, *, compressed: bool, asynchronous: bool
) -> None:
    client = importlib.import_module(family)
    integration = importlib.import_module(f"trialkit.replay.{family}")
    body = b"data: ok\n\n"
    wire = gzip.compress(body) if compressed else body
    headers = {"content-type": "text/event-stream", "x-live": "retained"}
    if compressed:
        headers["content-encoding"] = "gzip"
    rows: Cassette = []
    saved: list[int] = []

    class OneShot(
        httpx.SyncByteStream, httpx.AsyncByteStream, httpx2.SyncByteStream, httpx2.AsyncByteStream
    ):
        def __init__(self) -> None:
            self.chunks = iter([wire])

        def __iter__(self) -> Any:
            return self.chunks

        async def __aiter__(self) -> Any:
            for chunk in self.chunks:
                yield chunk

    def upstream(_: Any) -> Any:
        response = client.Response(200, headers=headers, stream=OneShot())
        response.read()
        return response

    async def async_upstream(_: Any) -> Any:
        response = client.Response(200, headers=headers, stream=OneShot())
        await response.aread()
        return response

    if asynchronous:

        async def run() -> None:
            transport = integration.recording_transport(
                client.MockTransport(async_upstream), rows, save=lambda _: saved.append(1)
            )
            async with client.AsyncClient(transport=transport) as native:
                live = await native.get("https://model.test/stream")
                assert live.content == body
                assert b"".join([chunk async for chunk in live.aiter_bytes()]) == body
                assert live.headers["x-live"] == "retained"
            async with client.AsyncClient(transport=integration.replay_transport(rows)) as native:
                assert (await native.get("https://model.test/stream")).content == body

        asyncio.run(run())
    else:
        transport = integration.recording_transport(
            client.MockTransport(upstream), rows, save=lambda _: saved.append(1)
        )
        with client.Client(transport=transport) as native:
            live = native.get("https://model.test/stream")
            assert live.content == body
            assert b"".join(live.iter_bytes()) == body
            assert live.headers["x-live"] == "retained"
        with client.Client(transport=integration.replay_transport(rows)) as native:
            assert native.get("https://model.test/stream").content == body
    assert saved == [1]
    stored = cast(_StreamResponse, rows[0]["responses"][0])
    assert "chunks" in stored
    assert stored["chunks"] == [body.decode()]
