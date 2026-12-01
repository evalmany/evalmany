"""An upstream close failure always surfaces, including after a failed stream save."""

from __future__ import annotations

import asyncio
import importlib
from typing import Any

import httpx
import httpx2
import pytest

from trialkit.core import InfrastructureError
from trialkit.replay import Cassette


@pytest.mark.parametrize("family", ["httpx", "httpx2"])
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("save_fails", [False, True])
def test_early_close_wraps_upstream_failure(
    family: str, *, asynchronous: bool, save_fails: bool
) -> None:
    client = importlib.import_module(family)
    integration = importlib.import_module(f"trialkit.replay.{family}")
    rows: Cassette = []
    failure = ValueError("cannot save")
    cleanup = OSError("stream close failed")

    class Source(
        httpx.SyncByteStream, httpx.AsyncByteStream, httpx2.SyncByteStream, httpx2.AsyncByteStream
    ):
        def __iter__(self) -> Any:
            yield b"data: ok\n\n"

        async def __aiter__(self) -> Any:
            yield b"data: ok\n\n"

        def close(self) -> None:
            raise cleanup

        async def aclose(self) -> None:
            raise cleanup

    def save(_: Cassette) -> None:
        if save_fails:
            raise failure

    transport = integration.recording_transport(
        client.MockTransport(
            lambda _: client.Response(
                200, headers={"content-type": "text/event-stream"}, stream=Source()
            )
        ),
        rows,
        save=save,
    )

    async def async_close() -> None:
        response = await transport.handle_async_request(
            client.Request("GET", "https://model.test/")
        )
        await response.aclose()

    def sync_close() -> None:
        response = transport.handle_request(client.Request("GET", "https://model.test/"))
        response.close()

    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(async_close()) if asynchronous else sync_close()
    assert caught.value.__cause__ is cleanup
    if save_fails:
        request = client.Request("GET", "https://model.test/later")
        with pytest.raises(InfrastructureError) as later:
            (
                asyncio.run(transport.handle_async_request(request))
                if asynchronous
                else transport.handle_request(request)
            )
        assert later.value.__cause__ is failure
