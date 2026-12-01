"""Stream close preserves control flow and wraps ordinary failures with prior-error notes."""

from __future__ import annotations

import asyncio
import importlib
from collections.abc import AsyncIterator, Iterator

import httpx
import httpx2
import pytest

from trialkit.core import InfrastructureError
from trialkit.replay import Cassette, _state, _transport


@pytest.mark.parametrize("family", ["httpx", "httpx2"])
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("scenario", ["none", "propagating", "inside-except", "after-handled"])
def test_close_failure_is_always_infrastructure(
    family: str, monkeypatch: pytest.MonkeyPatch, *, asynchronous: bool, scenario: str
) -> None:
    client = importlib.import_module(family)
    integration = importlib.import_module(f"trialkit.replay.{family}")
    monkeypatch.setattr(_state, "MAX_STREAM_BYTES", 4)
    errors: list[InfrastructureError] = []
    check = _state.check_stream_bytes

    def capture_error(size: int, *, raw: bool = False) -> None:
        try:
            check(size, raw=raw)
        except InfrastructureError as error:
            errors.append(error)
            raise

    monkeypatch.setattr(_transport, "check_stream_bytes", capture_error)
    cleanup = OSError("upstream close failed")
    rows: Cassette = []
    saves: list[int] = []

    class Source(
        httpx.SyncByteStream, httpx.AsyncByteStream, httpx2.SyncByteStream, httpx2.AsyncByteStream
    ):
        def __iter__(self) -> Iterator[bytes]:
            yield b"1234" if scenario == "none" else b"12345"

        async def __aiter__(self) -> AsyncIterator[bytes]:
            yield b"1234" if scenario == "none" else b"12345"

        def close(self) -> None:
            raise cleanup

        async def aclose(self) -> None:
            raise cleanup

    transport = integration.recording_transport(
        client.MockTransport(
            lambda _: client.Response(
                200, headers={"content-type": "text/event-stream"}, stream=Source()
            )
        ),
        rows,
        save=lambda _: saves.append(1),
    )

    def sync_read() -> None:
        with (
            client.Client(transport=transport) as native,
            native.stream("GET", "https://model.test/stream") as response,
        ):
            if scenario == "none":
                return
            if scenario in ("inside-except", "after-handled"):
                try:
                    b"".join(response.stream)
                except InfrastructureError:
                    if scenario == "inside-except":
                        response.close()
                if scenario == "after-handled":
                    response.close()
            else:
                b"".join(response.stream)

    async def async_read() -> None:
        async with (
            client.AsyncClient(transport=transport) as native,
            native.stream("GET", "https://model.test/stream") as response,
        ):
            if scenario == "none":
                return
            if scenario in ("inside-except", "after-handled"):
                try:
                    b"".join([part async for part in response.stream])
                except InfrastructureError:
                    if scenario == "inside-except":
                        await response.aclose()
                if scenario == "after-handled":
                    await response.aclose()
            else:
                b"".join([part async for part in response.stream])

    with pytest.raises(InfrastructureError, match="upstream close failed") as caught:
        asyncio.run(async_read()) if asynchronous else sync_read()
    assert caught.value.__cause__ is cleanup
    if scenario == "none":
        assert errors == []
        assert len(rows) == 1
        assert saves == [1]
    else:
        assert len(errors) == 1
        assert f"{type(errors[0]).__name__}: {errors[0]}" in "\n".join(caught.value.__notes__)
        if scenario == "after-handled":
            assert cleanup.__context__ is None
        else:
            assert cleanup.__context__ is errors[0]
        assert rows == []
        assert saves == []


@pytest.mark.parametrize("family", ["httpx", "httpx2"])
def test_task_cancelled_during_upstream_aclose_stays_cancelled(family: str) -> None:
    client = importlib.import_module(family)
    integration = importlib.import_module(f"trialkit.replay.{family}")

    async def run() -> None:
        entered = asyncio.Event()
        release = asyncio.Event()

        class Source(httpx.AsyncByteStream, httpx2.AsyncByteStream):
            async def __aiter__(self) -> AsyncIterator[bytes]:
                yield b"data: ok\n\n"

            async def aclose(self) -> None:
                entered.set()
                await release.wait()

        transport = integration.recording_transport(
            client.MockTransport(
                lambda _: client.Response(
                    200, headers={"content-type": "text/event-stream"}, stream=Source()
                )
            ),
            [],
        )
        response = await transport.handle_async_request(
            client.Request("GET", "https://model.test/stream")
        )
        closing = asyncio.create_task(response.aclose())
        await entered.wait()
        closing.cancel()
        try:
            with pytest.raises(asyncio.CancelledError):
                await closing
            assert closing.cancelled()
        finally:
            release.set()

    asyncio.run(run())


@pytest.mark.parametrize("family", ["httpx", "httpx2"])
@pytest.mark.parametrize("control_type", [KeyboardInterrupt, SystemExit])
def test_sync_upstream_close_preserves_control_flow(
    family: str, control_type: type[BaseException]
) -> None:
    client = importlib.import_module(family)
    integration = importlib.import_module(f"trialkit.replay.{family}")
    control = control_type("stop")

    class Source(httpx.SyncByteStream, httpx2.SyncByteStream):
        def __iter__(self) -> Iterator[bytes]:
            yield b"data: ok\n\n"

        def close(self) -> None:
            raise control

    transport = integration.recording_transport(
        client.MockTransport(
            lambda _: client.Response(
                200, headers={"content-type": "text/event-stream"}, stream=Source()
            )
        ),
        [],
    )
    response = transport.handle_request(client.Request("GET", "https://model.test/stream"))
    with pytest.raises(control_type) as caught:
        response.close()
    assert caught.value is control
