"""Stream header values map each octet to the same Latin-1 code point in JSON."""

from __future__ import annotations

import asyncio
import importlib
from pathlib import Path
from typing import Any, cast

import httpx
import httpx2
import pytest

from trialkit.replay import Cassette, read_cassette
from trialkit.replay._types import _StreamResponse


@pytest.mark.parametrize("family", ["httpx", "httpx2"])
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("buffered", [False, True])
@pytest.mark.parametrize("parameter", [b"\xe9", b"\xc3\xa9"])
def test_non_ascii_header_octets_round_trip(
    family: str, parameter: bytes, *, asynchronous: bool, buffered: bool
) -> None:
    client = importlib.import_module(family)
    integration = importlib.import_module(f"trialkit.replay.{family}")
    header = b'text/event-stream; note="' + parameter + b'"'
    body = b"data: ok\n\n"
    rows: Cassette = []

    class Source(
        httpx.SyncByteStream, httpx.AsyncByteStream, httpx2.SyncByteStream, httpx2.AsyncByteStream
    ):
        def __iter__(self) -> Any:
            yield body

        async def __aiter__(self) -> Any:
            yield body

    def upstream(_: Any) -> Any:
        return client.Response(
            200,
            headers=[(b"content-type", header)],
            **({"content": body} if buffered else {"stream": Source()}),
        )

    record = integration.recording_transport(client.MockTransport(upstream), rows)
    if asynchronous:
        # Construct replay only after recording populated the cassette.
        async def roundtrip() -> None:
            async with client.AsyncClient(transport=record) as native:
                assert (await native.get("https://model.test/stream")).content == body
            async with client.AsyncClient(transport=integration.replay_transport(rows)) as native:
                response = await native.get("https://model.test/stream")
                assert response.content == body
                assert response.headers.raw == [(b"content-type", header)]

        asyncio.run(roundtrip())
    else:
        with client.Client(transport=record) as native:
            assert native.get("https://model.test/stream").content == body
        with client.Client(transport=integration.replay_transport(rows)) as native:
            response = native.get("https://model.test/stream")
            assert response.content == body
            assert response.headers.raw == [(b"content-type", header)]
    stored = cast(_StreamResponse, rows[0]["responses"][0])
    assert "chunks" in stored
    assert stored["headers"] == {"content-type": header.decode("latin-1")}


@pytest.mark.parametrize("family", ["httpx", "httpx2"])
def test_reads_shared_header_octet_fixture(family: str) -> None:
    client = importlib.import_module(family)
    integration = importlib.import_module(f"trialkit.replay.{family}")
    rows = read_cassette(Path(__file__).parents[3] / "spec/fixtures/replay/header-octets.json")
    with client.Client(transport=integration.replay_transport(rows)) as native:
        response = native.get("https://model.test/stream")
        assert response.content == b"data: ok\n\n"
        assert response.headers.raw == [(b"content-type", b'text/event-stream; note="\xe9"')]
