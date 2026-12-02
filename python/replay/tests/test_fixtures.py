"""Both languages read the manifest; each pins a cassette made by the other writer."""

from __future__ import annotations

import builtins
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from python.replay.tests.support import ByteChunks
from trialkit.replay import (
    Cassette,
    read_cassette,
    write_cassette,
)
from trialkit.replay.httpx import recording_transport, replay_transport

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "spec/fixtures/replay"
MANIFEST = json.loads((FIXTURES / "manifest.json").read_text("utf-8"))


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


def test_matches_without_extra_json_fields_and_preserves_them_inside_entries_only(
    tmp_path: Path,
) -> None:
    source = FIXTURES / "extra-fields.json"
    cassette = read_cassette(source)
    with httpx.Client(transport=replay_transport(cassette)) as client:
        response = client.get("https://model.test/extras")
    assert response.status_code == 200
    assert response.json() == "kept"
    path = tmp_path / source.name
    write_cassette(path, cassette)
    entries = json.loads(source.read_bytes())["entries"]
    assert json.loads(path.read_bytes()) == {"version": 1, "entries": entries}


@pytest.mark.parametrize("row", MANIFEST["invalid"], ids=lambda row: row["file"])
def test_rejects_shared_invalid_cassettes_with_exact_class(row: dict[str, Any]) -> None:
    error_class = getattr(builtins, row["error"]["python"])
    with pytest.raises(error_class) as caught:
        read_cassette(FIXTURES / row["file"])
    assert type(caught.value) is error_class
    assert row["problem"] in str(caught.value)


@pytest.mark.parametrize(
    "row",
    [
        row
        for row in MANIFEST["invalid"]
        if row["file"].startswith("stream-header-") or row["file"] == "legacy-fetch-text-key.json"
    ],
    ids=lambda row: row["file"],
)
def test_invalid_seed_is_misuse_before_upstream_or_replacement(
    row: dict[str, Any], tmp_path: Path
) -> None:
    entries = json.loads((FIXTURES / row["file"]).read_bytes())["entries"]
    path = tmp_path / "kept.json"
    write_cassette(path, [])
    previous = path.read_bytes()
    upstream = httpx.MockTransport(lambda _: pytest.fail("unexpected upstream"))
    for attempt in (
        lambda: replay_transport(entries),
        lambda: recording_transport(
            upstream, entries, save=lambda _: pytest.fail("unexpected save")
        ),
        lambda: write_cassette(path, entries),
    ):
        with pytest.raises(TypeError, match=row["problem"]) as caught:
            attempt()
        assert getattr(caught.value, "trialkit", None) == "misuse"
    assert path.read_bytes() == previous


def test_replays_decoded_chunks_with_explicit_identity_encoding() -> None:
    rows = read_cassette(FIXTURES / "stream-identity.json")
    with httpx.Client(transport=replay_transport(rows)) as client:
        response = client.get("https://model.test/stream")
    assert response.headers["content-encoding"].strip(" \t") == "IdEnTiTy"
    assert response.content == b"data: ok\n\n"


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
