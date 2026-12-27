"""Native content decoding must not bypass the portable recording byte limit."""

from __future__ import annotations

import asyncio
import gzip
import json
from pathlib import Path
from typing import cast

import pytest

from evalmany.core import InfrastructureError
from evalmany.replay import Cassette, _state
from evalmany.replay._types import _StreamResponse
from python.replay.tests.support import FAMILIES, ByteChunks, native_backend

FIXTURE = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/decoded-limit.json").read_text("utf-8")
)
CAPS = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/stream-close.json").read_bytes()
)


def test_production_raw_cap_matches_fixture() -> None:
    assert CAPS["maxRawBytes"] == _state.MAX_RAW_STREAM_BYTES
    assert CAPS["maxDecodedBytes"] == _state.MAX_STREAM_BYTES


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize(
    ("cap", "size", "overflow"),
    [
        *(
            ("decoded-response", size, size > FIXTURE["testLimitBytes"])
            for size in FIXTURE["sizes"]
        ),
        pytest.param("raw-read", 5, False, id="raw-exact"),
        pytest.param("raw-read", 5, True, id="raw-over"),
    ],
)
def test_compressed_stream_enforces_independent_limits(  # noqa: PLR0913 - each limit is independent
    family: str,
    cap: str,
    size: int,
    monkeypatch: pytest.MonkeyPatch,
    *,
    asynchronous: bool,
    overflow: bool,
) -> None:
    client, integration = native_backend(family)
    body = b"x" * size
    wire = gzip.compress(body)
    assert len(wire) < 64
    if cap == "raw-read":
        assert len(wire) > len(body)
        monkeypatch.setattr(_state, "MAX_STREAM_BYTES", len(body) + 1)
        monkeypatch.setattr(_state, "MAX_RAW_STREAM_BYTES", len(wire) - int(overflow))
    else:
        assert len(wire) < _state.MAX_RAW_STREAM_BYTES
        monkeypatch.setattr(_state, "MAX_STREAM_BYTES", FIXTURE["testLimitBytes"])
    rows: Cassette = []
    saves: list[int] = []
    stream = ByteChunks([wire[offset : offset + 3] for offset in range(0, len(wire), 3)])

    transport = integration.recording_transport(
        client.MockTransport(
            lambda _: client.Response(
                200,
                headers={"content-type": "text/event-stream", "content-encoding": "gzip"},
                stream=stream,
            )
        ),
        rows,
        save=lambda _: saves.append(1),
    )

    cap_failure = pytest.raises(InfrastructureError, match=f"{cap} cap")

    async def async_read() -> bytes:
        native = client.AsyncClient(transport=transport)
        content = bytes((await native.get("https://model.test/stream")).content)
        if overflow:
            with cap_failure:
                await native.aclose()
        else:
            await native.aclose()
        return content

    def sync_read() -> bytes:
        native = client.Client(transport=transport)
        content = bytes(native.get("https://model.test/stream").content)
        if overflow:
            with cap_failure:
                native.close()
        else:
            native.close()
        return content

    assert (asyncio.run(async_read()) if asynchronous else sync_read()) == body

    if overflow:
        assert rows == []
        assert saves == []
    else:
        assert saves == [1]
        stored = cast(_StreamResponse, rows[0]["responses"][0])
        assert "chunks" in stored
        assert "".join(stored["chunks"]).encode() == body
    assert stream.closes == 1
