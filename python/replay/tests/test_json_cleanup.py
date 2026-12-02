"""A failed eager read closes upstream without replacing the original failure."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Iterator

import pytest

from python.replay.tests.support import FAMILIES, ByteChunks, native_backend
from trialkit.replay import Cassette


@pytest.mark.parametrize("backend", FAMILIES)
@pytest.mark.parametrize("kind", ["sync", "async", "cancel"])
@pytest.mark.parametrize("media", ["application/json", "text/event-stream"])
def test_failed_read_closes_upstream(backend: str, kind: str, media: str) -> None:
    http, adapter = native_backend(backend)
    error = http.ReadError("broken JSON read")
    cassette: Cassette = []
    saves: list[Cassette] = []
    started = asyncio.Event()

    class Stream(ByteChunks):
        def __iter__(self) -> Iterator[bytes]:
            yield b'{"prefix":'
            raise error

        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b'{"prefix":'
            if kind == "cancel":
                started.set()
                await asyncio.Event().wait()
            raise error

    stream = Stream([])
    response = http.Response(200, headers={"content-type": media}, stream=stream)
    transport = adapter.recording_transport(
        http.MockTransport(lambda _: response), cassette, save=saves.append
    )
    if kind == "sync":
        with http.Client(transport=transport, trust_env=False) as client:
            with pytest.raises(http.ReadError) as caught:
                client.get("https://model.test/v1")
            assert caught.value is error
            assert str(caught.value.request.url) == "https://model.test/v1"
            assert stream.closed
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
                    assert str(caught.value.request.url) == "https://model.test/v1"
                assert stream.closed
                assert response.is_closed

        asyncio.run(run())
    assert cassette == []
    assert saves == []


@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("backend", FAMILIES)
@pytest.mark.parametrize("media", ["application/json", "text/event-stream"])
def test_cleanup_failure_does_not_replace_the_read_error(
    backend: str, media: str, *, asynchronous: bool
) -> None:
    http, adapter = native_backend(backend)
    error = http.ReadError("original read error")

    class Stream(ByteChunks):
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

    response = http.Response(200, headers={"content-type": media}, stream=Stream([]))
    transport = adapter.recording_transport(http.MockTransport(lambda _: response), [])

    async def run() -> None:
        async with http.AsyncClient(transport=transport, trust_env=False) as client:
            with pytest.raises(http.ReadError) as caught:
                await client.get("https://model.test/v1")
            assert caught.value is error
            assert any("cleanup failed" in note for note in error.__notes__)

    if asynchronous:
        asyncio.run(run())
    else:
        with http.Client(transport=transport, trust_env=False) as client:
            with pytest.raises(http.ReadError) as caught:
                client.get("https://model.test/v1")
            assert caught.value is error
            assert any("cleanup failed" in note for note in error.__notes__)
