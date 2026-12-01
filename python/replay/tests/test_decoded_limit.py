"""Native content decoding must not bypass the portable recording byte limit."""

from __future__ import annotations

import asyncio
import gzip
import importlib
import json
from pathlib import Path
from typing import Any, cast

import httpx
import httpx2
import pytest

from trialkit.core import InfrastructureError
from trialkit.replay import Cassette, _state
from trialkit.replay._types import _StreamResponse

FIXTURE = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/decoded-limit.json").read_text("utf-8")
)


@pytest.mark.parametrize("family", ["httpx", "httpx2"])
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("size", FIXTURE["sizes"])
def test_compressed_stream_enforces_decoded_limit_incrementally(
    family: str, size: int, monkeypatch: pytest.MonkeyPatch, *, asynchronous: bool
) -> None:
    monkeypatch.setattr(_state, "MAX_STREAM_BYTES", FIXTURE["testLimitBytes"])
    client = importlib.import_module(family)
    integration = importlib.import_module(f"trialkit.replay.{family}")
    body = b"x" * size
    wire = gzip.compress(body)
    assert len(wire) < 64
    rows: Cassette = []
    saves: list[int] = []

    class Source(
        httpx.SyncByteStream, httpx.AsyncByteStream, httpx2.SyncByteStream, httpx2.AsyncByteStream
    ):
        def __iter__(self) -> Any:
            for offset in range(0, len(wire), 3):
                yield wire[offset : offset + 3]

        async def __aiter__(self) -> Any:
            for chunk in self:
                yield chunk

    transport = integration.recording_transport(
        client.MockTransport(
            lambda _: client.Response(
                200,
                headers={"content-type": "text/event-stream", "content-encoding": "gzip"},
                stream=Source(),
            )
        ),
        rows,
        save=lambda _: saves.append(1),
    )

    async def async_read() -> bytes:
        async with client.AsyncClient(transport=transport) as native:
            return bytes((await native.get("https://model.test/stream")).content)

    def sync_read() -> bytes:
        with client.Client(transport=transport) as native:
            return bytes(native.get("https://model.test/stream").content)

    if size > 64:
        with pytest.raises(InfrastructureError, match="decoded-response cap"):
            asyncio.run(async_read()) if asynchronous else sync_read()
        assert rows == []
        assert saves == []
    else:
        assert (asyncio.run(async_read()) if asynchronous else sync_read()) == body
        assert saves == [1]
        stored = cast(_StreamResponse, rows[0]["responses"][0])
        assert "chunks" in stored
        assert "".join(stored["chunks"]).encode() == body
