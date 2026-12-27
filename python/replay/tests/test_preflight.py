"""Binary request keys through buffered native and stdlib transports."""

from __future__ import annotations

import importlib
import json
from pathlib import Path
from typing import Any, cast

import pytest

from evalmany.judge.http import HttpRequest, HttpResponse
from evalmany.replay import Cassette, read_cassette, recording_http, replay_http, write_cassette

_BINARY = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/binary-requests.json").read_text("utf-8")
)
_URL = _BINARY["url"]


@pytest.mark.parametrize("backend", ["httpx", "httpx2", "stdlib"])
@pytest.mark.parametrize("row", _BINARY["requests"], ids=lambda row: row["id"])
def test_binary_request_keys(tmp_path: Path, backend: str, row: dict[str, Any]) -> None:
    payload = bytes.fromhex(row["hex"])
    headers = {"content-type": row["contentType"]} if "contentType" in row else {}
    answer = {"answer": row["id"]}
    cassette: Cassette = []
    path = tmp_path / "calls.json"

    if backend == "stdlib":

        def send(request: HttpRequest) -> HttpResponse:
            assert request.body == payload
            return HttpResponse(
                200, {"content-type": "application/json"}, json.dumps(answer).encode()
            )

        request = HttpRequest("POST", _URL, headers, payload)
        assert recording_http(send, cassette)(request).status == 200
        write_cassette(path, cassette)
        replay = replay_http(read_cassette(path))
        assert replay(HttpRequest("POST", _URL, headers, b"*")).status == 404
        assert json.loads(replay(request).body) == answer
    else:
        http = importlib.import_module(backend)
        adapter = importlib.import_module(f"evalmany.replay.{backend}")

        def upstream(request: Any) -> Any:
            assert request.content == payload
            return http.Response(200, json=answer)

        transport = adapter.recording_transport(http.MockTransport(upstream), cassette)
        with http.Client(transport=transport, trust_env=False) as client:
            assert client.post(_URL, headers=headers, content=payload).json() == answer
        write_cassette(path, cassette)
        with http.Client(
            transport=adapter.replay_transport(read_cassette(path)), trust_env=False
        ) as client:
            assert client.post(_URL, headers=headers, content=b"*").status_code == 404
            assert client.post(_URL, headers=headers, content=payload).json() == answer

    assert cassette == [
        {
            "request": {"method": "POST", "url": _URL, **row["key"]},
            "responses": [{"status": 200, "body": answer}],
        }
    ]


@pytest.mark.parametrize("key", _BINARY["invalidKeys"])
def test_rejects_invalid_or_ambiguous_saved_binary_keys(key: dict[str, Any]) -> None:
    cassette = cast(
        Cassette,
        [
            {
                "request": {"method": "POST", "url": _URL, **key},
                "responses": [{"status": 200, "body": "reply"}],
            }
        ],
    )
    with pytest.raises(TypeError, match="bodySha256"):
        replay_http(cassette)
