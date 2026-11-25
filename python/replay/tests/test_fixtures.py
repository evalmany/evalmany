"""Both languages read the manifest; each pins a cassette made by the other writer."""

from __future__ import annotations

import builtins
import json
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest

from trialkit.replay import (
    Cassette,
    read_cassette,
    write_cassette,
)
from trialkit.replay.httpx import recording_transport, replay_transport

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "spec/fixtures/replay"
MANIFEST = json.loads((FIXTURES / "manifest.json").read_text("utf-8"))


class ByteChunks(httpx.SyncByteStream, httpx.AsyncByteStream):
    def __init__(self, chunks: list[bytes]) -> None:
        self.chunks = chunks
        self.closed = False

    def __iter__(self) -> Iterator[bytes]:
        yield from self.chunks

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self.chunks:
            yield chunk

    def close(self) -> None:
        self.closed = True

    async def aclose(self) -> None:
        self.closed = True


def outgoing(client: httpx.Client, call: dict[str, Any]) -> httpx.Response:
    return client.request(
        call["method"],
        call["url"],
        headers=call.get("headers"),
        content=call.get("text", "").encode("utf-8"),
    )


def fake_response(call: dict[str, Any]) -> httpx.Response:
    response = call["response"]
    if "chunks" in response:
        stream = ByteChunks([chunk.encode("utf-8") for chunk in response["chunks"]])
        return httpx.Response(response["status"], headers=response["headers"], stream=stream)
    return httpx.Response(
        response["status"], headers=response["headers"], content=response["text"].encode("utf-8")
    )


@pytest.mark.parametrize("file", MANIFEST["valid"])
def test_accepts_shared_cassettes(file: str) -> None:
    assert isinstance(read_cassette(FIXTURES / file), list)


@pytest.mark.parametrize("row", MANIFEST["invalid"], ids=lambda row: row["file"])
def test_rejects_shared_invalid_cassettes_with_exact_class(row: dict[str, Any]) -> None:
    error_class = getattr(builtins, row["error"]["python"])
    with pytest.raises(error_class) as caught:
        read_cassette(FIXTURES / row["file"])
    assert type(caught.value) is error_class
    assert row["problem"] in str(caught.value)


@pytest.mark.parametrize("recording", MANIFEST["recordings"], ids=lambda row: row["writer"])
def test_replays_the_other_language_bytes(recording: dict[str, Any]) -> None:
    transport = replay_transport(
        read_cassette(FIXTURES / recording["file"]),
        match_headers=recording["matchHeaders"],
        redact_query=recording["redactQuery"],
    )
    with httpx.Client(transport=transport) as client:
        for call in recording["calls"]:
            response = outgoing(client, call)
            assert response.status_code == call["response"]["status"]
            assert response.content == call["expected"].encode("utf-8")
            expected_type = (
                call["response"]["headers"]["content-type"]
                if "chunks" in call["response"]
                else "application/json"
            )
            assert response.headers["content-type"] == expected_type


def test_pins_a_cassette_actually_recorded_and_written_by_python(tmp_path: Path) -> None:
    recording = next(row for row in MANIFEST["recordings"] if row["writer"] == "python")
    calls = iter(recording["calls"])

    def upstream(request: httpx.Request) -> httpx.Response:
        return fake_response(next(calls))

    cassette: Cassette = []
    transport = recording_transport(httpx.MockTransport(upstream), cassette)
    with httpx.Client(transport=transport) as client:
        for call in recording["calls"]:
            outgoing(client, call)
    path = tmp_path / "python.json"
    write_cassette(path, cassette)
    assert path.read_bytes() == (FIXTURES / recording["file"]).read_bytes()
