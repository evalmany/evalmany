"""Eagerly recorded native responses retain decoded content and live metadata."""

from __future__ import annotations

import asyncio
import gzip
from collections.abc import AsyncIterator, Iterator
from datetime import timedelta
from typing import Any, cast

import pytest

from evalmany.replay import Cassette
from evalmany.replay._types import _StreamResponse
from python.replay.tests.support import FAMILIES, ByteChunks, native_backend


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("compressed", [False, True])
@pytest.mark.parametrize("pre_read", [False, True])
@pytest.mark.parametrize("asynchronous", [False, True])
def test_complete_stream_retains_live_and_replayed_bytes(
    family: str, *, compressed: bool, pre_read: bool, asynchronous: bool
) -> None:
    client, integration = native_backend(family)
    body = b"data: ok\n\n"
    wire = gzip.compress(body) if compressed else body
    headers = {"content-type": "text/event-stream", "x-live": "retained"}
    if compressed:
        headers["content-encoding"] = "gzip"
    rows: Cassette = []
    saved: list[int] = []

    class OneShot(ByteChunks):
        def __init__(self) -> None:
            super().__init__([wire])
            self.once = iter(self.chunks)

        def __iter__(self) -> Iterator[bytes]:
            return self.once

        async def __aiter__(self) -> AsyncIterator[bytes]:
            for chunk in self.once:
                yield chunk

    def source() -> Any:
        return client.Response(200, headers=headers, stream=OneShot(), extensions={"trace": "kept"})

    def upstream(_: Any) -> Any:
        response = source()
        if pre_read:
            response.read()
            response.elapsed = timedelta(seconds=2)
        return response

    async def async_upstream(_: Any) -> Any:
        response = source()
        if pre_read:
            await response.aread()
            response.elapsed = timedelta(seconds=2)
        return response

    def check(live: Any) -> None:
        assert live.headers["x-live"] == "retained"
        assert live.headers.get("content-encoding") == headers.get("content-encoding")
        assert live.extensions["trace"] == "kept"
        assert live.num_bytes_downloaded == len(wire)
        assert live.is_closed
        assert live.is_stream_consumed
        if pre_read:
            assert live.elapsed == timedelta(seconds=2)
        else:
            assert isinstance(live.elapsed, timedelta)
        assert live.content == body
        assert saved == [1]

    if asynchronous:

        async def run() -> None:
            transport = integration.recording_transport(
                client.MockTransport(async_upstream), rows, save=lambda _: saved.append(1)
            )
            async with (
                client.AsyncClient(transport=transport) as native,
                native.stream("GET", "https://model.test/stream") as live,
            ):
                check(live)
                with pytest.raises(client.StreamConsumed):
                    await anext(live.aiter_raw())
                assert await live.aread() == live.read() == body
            async with client.AsyncClient(transport=integration.replay_transport(rows)) as native:
                assert (await native.get("https://model.test/stream")).content == body

        asyncio.run(run())
    else:
        transport = integration.recording_transport(
            client.MockTransport(upstream), rows, save=lambda _: saved.append(1)
        )
        with (
            client.Client(transport=transport) as native,
            native.stream("GET", "https://model.test/stream") as live,
        ):
            check(live)
            with pytest.raises(client.StreamConsumed):
                next(live.iter_raw())
            assert live.read() == asyncio.run(live.aread()) == body
        with client.Client(transport=integration.replay_transport(rows)) as native:
            assert native.get("https://model.test/stream").content == body
    assert saved == [1]
    stored = cast(_StreamResponse, rows[0]["responses"][0])
    assert "chunks" in stored
    assert stored["chunks"] == [body.decode()]
