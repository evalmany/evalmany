"""A buffered SSE response still delivers its bytes before a save failure at EOF."""

from __future__ import annotations

import asyncio
import gzip
import importlib

import pytest

from trialkit.core import InfrastructureError
from trialkit.replay import Cassette


@pytest.mark.parametrize("family", ["httpx", "httpx2"])
@pytest.mark.parametrize("asynchronous", [False, True])
def test_cached_compressed_stream_retains_save_error_boundary(
    family: str, *, asynchronous: bool
) -> None:
    client = importlib.import_module(family)
    integration = importlib.import_module(f"trialkit.replay.{family}")
    body = b"data: ok\n\n"
    failure = OSError("full disk")
    rows: Cassette = []

    def save(_: Cassette) -> None:
        raise failure

    transport = integration.recording_transport(
        client.MockTransport(
            lambda _: client.Response(
                200,
                headers={"content-type": "text/event-stream", "content-encoding": "gzip"},
                content=gzip.compress(body),
            )
        ),
        rows,
        save=save,
    )

    async def async_read() -> None:
        response = await transport.handle_async_request(
            client.Request("GET", "https://model.test/stream")
        )
        iterator = response.aiter_bytes()
        assert await anext(iterator) == body
        with pytest.raises(InfrastructureError) as caught:
            await anext(iterator)
        assert caught.value.__cause__ is failure

    def sync_read() -> None:
        response = transport.handle_request(client.Request("GET", "https://model.test/stream"))
        iterator = response.iter_bytes()
        assert next(iterator) == body
        with pytest.raises(InfrastructureError) as caught:
            next(iterator)
        assert caught.value.__cause__ is failure

    asyncio.run(async_read()) if asynchronous else sync_read()
    assert len(rows) == 1
