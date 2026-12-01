"""An eager JSON read must release an upstream response that the caller never receives."""

from __future__ import annotations

import asyncio
import importlib
from collections.abc import AsyncIterator, Iterator

import httpx
import httpx2
import pytest

from trialkit.replay import Cassette


@pytest.mark.parametrize("backend", ["httpx", "httpx2"])
@pytest.mark.parametrize("kind", ["sync", "async", "cancel"])
def test_failed_json_read_closes_upstream(backend: str, kind: str) -> None:
    http = importlib.import_module(backend)
    adapter = importlib.import_module(f"trialkit.replay.{backend}")
    error = http.ReadError("broken JSON read")
    closed = False
    cassette: Cassette = []
    saves: list[Cassette] = []
    started = asyncio.Event()

    class Stream(
        httpx.SyncByteStream,
        httpx.AsyncByteStream,
        httpx2.SyncByteStream,
        httpx2.AsyncByteStream,
    ):
        def __iter__(self) -> Iterator[bytes]:
            yield b'{"prefix":'
            raise error

        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b'{"prefix":'
            if kind == "cancel":
                started.set()
                await asyncio.Event().wait()
            raise error

        def close(self) -> None:
            nonlocal closed
            closed = True

        async def aclose(self) -> None:
            self.close()

    response = http.Response(200, headers={"content-type": "application/json"}, stream=Stream())
    transport = adapter.recording_transport(
        http.MockTransport(lambda _: response), cassette, save=saves.append
    )
    if kind == "sync":
        with http.Client(transport=transport, trust_env=False) as client:
            with pytest.raises(http.ReadError) as caught:
                client.get("https://model.test/v1")
            assert caught.value is error
            assert closed
            assert response.is_closed
    else:

        async def run() -> None:
            async with http.AsyncClient(transport=transport, trust_env=False) as client:
                if kind == "cancel":
                    task = asyncio.create_task(client.get("https://model.test/v1"))
                    await started.wait()
                    task.cancel()
                    with pytest.raises(asyncio.CancelledError):
                        await task
                else:
                    with pytest.raises(http.ReadError) as caught:
                        await client.get("https://model.test/v1")
                    assert caught.value is error
                assert closed
                assert response.is_closed

        asyncio.run(run())
    assert cassette == []
    assert saves == []


@pytest.mark.parametrize("asynchronous", [False, True])
def test_cleanup_failure_does_not_replace_the_read_error(*, asynchronous: bool) -> None:
    import httpx

    from trialkit.replay.httpx import recording_transport

    error = httpx.ReadError("original read error")

    class Stream(httpx.SyncByteStream, httpx.AsyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            raise error
            yield b""  # Keep the failing source a byte iterator.

        async def __aiter__(self) -> AsyncIterator[bytes]:
            raise error
            yield b""

        def close(self) -> None:
            raise OSError("cleanup failed")

        async def aclose(self) -> None:
            self.close()

    response = httpx.Response(200, headers={"content-type": "application/json"}, stream=Stream())
    transport = recording_transport(httpx.MockTransport(lambda _: response), [])

    async def run() -> None:
        async with httpx.AsyncClient(transport=transport, trust_env=False) as client:
            with pytest.raises(httpx.ReadError) as caught:
                await client.get("https://model.test/v1")
            assert caught.value is error
            assert any("cleanup failed" in note for note in error.__notes__)

    if asynchronous:
        asyncio.run(run())
    else:
        with httpx.Client(transport=transport, trust_env=False) as client:
            with pytest.raises(httpx.ReadError) as caught:
                client.get("https://model.test/v1")
            assert caught.value is error
            assert any("cleanup failed" in note for note in error.__notes__)
