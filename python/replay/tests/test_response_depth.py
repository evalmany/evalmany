"""Reader-accepted JSON responses must remain replayable and writable beyond request-key depth."""

from __future__ import annotations

import hashlib
import importlib
import json
import sys
from pathlib import Path
from typing import Any

import pytest

from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import Cassette, read_cassette, recording_http, replay_http, write_cassette

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/replay/response-depths.json").read_text(
        "utf-8"
    )
)


@pytest.mark.parametrize("backend", ["stdlib", "httpx", "httpx2"])
@pytest.mark.parametrize("row", FIXTURE["responses"], ids=lambda row: str(row["levels"]))
def test_deep_response_read_replay_record_and_rewrite(
    tmp_path: Path, backend: str, row: dict[str, Any]
) -> None:
    body = ("[" * row["levels"] + "0" + "]" * row["levels"]).encode()
    url = FIXTURE["url"]
    path = tmp_path / "cassette.json"
    path.write_bytes(
        b'{"version":1,"entries":[{"request":{"method":"GET","url":"'
        + url.encode()
        + b'"},"responses":[{"status":200,"body":'
        + body
        + b"}]}]}"
    )
    cassette = read_cassette(path)

    def replay(entries: Cassette) -> bytes:
        if backend == "stdlib":
            return replay_http(entries)(HttpRequest("GET", url, {}, b"")).body
        http = importlib.import_module(backend)
        adapter = importlib.import_module(f"trialkit.replay.{backend}")
        with http.Client(transport=adapter.replay_transport(entries), trust_env=False) as client:
            return bytes(client.get(url).content)

    assert replay(cassette) == body
    write_cassette(path, cassette)
    assert hashlib.sha256(path.read_bytes()).hexdigest() == row["rewriteSha256"]
    recorded: Cassette = []
    if backend == "stdlib":
        record = recording_http(
            lambda _: HttpResponse(200, {"content-type": "application/json"}, body),
            recorded,
            save=lambda entries: write_cassette(path, entries),
        )
        assert record(HttpRequest("GET", url, {}, b"")).body == body
    else:
        http = importlib.import_module(backend)
        adapter = importlib.import_module(f"trialkit.replay.{backend}")
        with http.Client(
            transport=adapter.recording_transport(
                http.MockTransport(
                    lambda _: http.Response(
                        200, headers={"content-type": "application/json"}, content=body
                    )
                ),
                recorded,
                save=lambda entries: write_cassette(path, entries),
            ),
            trust_env=False,
        ) as client:
            assert client.get(url).content == body
    assert replay(recorded) == body
    assert hashlib.sha256(path.read_bytes()).hexdigest() == row["rewriteSha256"]


def test_deep_json_uses_no_python_recursion_and_keeps_scalar_rules() -> None:
    from trialkit.replay._json import dumps, loads

    nested = "[" * 510 + "0" + "]" * 510
    text = '{"nested":' + nested + r',"empty":[],"object":{},"text":"\ud800","string":"a\\b"}'
    previous = sys.getrecursionlimit()
    try:
        sys.setrecursionlimit(150)
        assert dumps(loads(text)) == text
        # CPython and the iterative fallback use different syntax diagnostics.
        with pytest.raises(ValueError, match=r"\S"):
            loads("[" * 510 + "0,]" + "]" * 509)
    finally:
        sys.setrecursionlimit(previous)


def test_response_cycles_fail_without_confusing_repeated_references() -> None:
    from trialkit.replay._json import dumps

    shared: list[object] = [0]
    assert dumps([shared, shared]) == "[[0],[0]]"
    shared.append(shared)
    with pytest.raises(ValueError, match="cycle"):
        dumps(shared)
