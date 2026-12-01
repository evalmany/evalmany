"""The request body's own 500 levels do not include its key or file envelope."""

from __future__ import annotations

import importlib
import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import Cassette, read_cassette, recording_http, replay_http, write_cassette

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/replay/request-depths.json").read_text(
        "utf-8"
    )
)


@pytest.mark.parametrize("backend", ["stdlib", "httpx", "httpx2"])
@pytest.mark.parametrize("mode", ["record", "auto"])
@pytest.mark.parametrize("row", FIXTURE["requests"], ids=lambda row: str(row["levels"]))
def test_exact_request_depth_boundary(
    tmp_path: Path, backend: str, mode: str, row: dict[str, Any]
) -> None:
    text = ("[" * row["levels"] + "0" + "]" * row["levels"]).encode()
    cassette: Cassette = []
    url = FIXTURE["url"]
    calls = 0

    def upstream_stdlib(request: HttpRequest) -> HttpResponse:
        nonlocal calls
        calls += 1
        return HttpResponse(200, {"content-type": "application/json"}, b'"reply"')

    if backend == "stdlib":
        recording_http(upstream_stdlib, cassette, mode=mode)(HttpRequest("POST", url, {}, text))
    else:
        http = importlib.import_module(backend)
        adapter = importlib.import_module(f"trialkit.replay.{backend}")

        def upstream(request: Any) -> Any:
            nonlocal calls
            calls += 1
            return http.Response(200, json="reply")

        with http.Client(
            transport=adapter.recording_transport(
                http.MockTransport(upstream), cassette, mode=mode
            ),
            trust_env=False,
        ) as client:
            client.post(url, content=text)
    assert calls == 1
    assert row["storedAs"] in cassette[0]["request"]
    path = tmp_path / "cassette.json"
    write_cassette(path, cassette)
    saved = read_cassette(path)
    for body, expected in ((text, 200), (b" " + text + b"\n", row["whitespaceStatus"])):
        if backend == "stdlib":
            assert replay_http(saved)(HttpRequest("POST", url, {}, body)).status == expected
        else:
            with http.Client(transport=adapter.replay_transport(saved), trust_env=False) as client:
                assert client.post(url, content=body).status_code == expected
