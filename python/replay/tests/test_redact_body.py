"""`redact_body` stores `REDACTED` for the named JSON paths and matches without their values."""

from __future__ import annotations

import importlib
import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import (
    Cassette,
    cassette_transport,
    read_cassette,
    recording_http,
    replay_http,
    write_cassette,
)

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/replay/redact-body.json").read_text(
        "utf-8"
    )
)
URL = FIXTURE["url"]
_MESSAGE = r'redact_body must hold JSON paths such as "metadata.request_id", got .* at index \d'


def _record(backend: str, mode: str, paths: list[str], body: str) -> tuple[Cassette, list[bytes]]:
    """Record one request. The second value holds the body bytes that the upstream received."""
    cassette: Cassette = []
    received: list[bytes] = []
    content = body.encode()
    if backend == "stdlib":

        def upstream(request: HttpRequest) -> HttpResponse:
            received.append(request.body)
            return HttpResponse(200, {"content-type": "application/json"}, b'"reply"')

        recording_http(upstream, cassette, redact_body=paths, mode=mode)(
            HttpRequest("POST", URL, {}, content)
        )
        return cassette, received
    http = importlib.import_module(backend)
    adapter = importlib.import_module(f"trialkit.replay.{backend}")

    def handle(request: Any) -> Any:
        received.append(request.content)
        return http.Response(200, json="reply")

    with http.Client(
        transport=adapter.recording_transport(
            http.MockTransport(handle), cassette, redact_body=paths, mode=mode
        ),
        trust_env=False,
    ) as client:
        client.post(URL, content=content)
    return cassette, received


def _status(backend: str, cassette: Cassette, paths: list[str], body: str) -> int:
    content = body.encode()
    if backend == "stdlib":
        reply = replay_http(cassette, redact_body=paths)(HttpRequest("POST", URL, {}, content))
        return reply.status
    http = importlib.import_module(backend)
    adapter = importlib.import_module(f"trialkit.replay.{backend}")
    with http.Client(
        transport=adapter.replay_transport(cassette, redact_body=paths), trust_env=False
    ) as client:
        return int(client.post(URL, content=content).status_code)


@pytest.mark.parametrize("backend", ["stdlib", "httpx", "httpx2"])
@pytest.mark.parametrize("mode", ["record", "auto"])
@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["name"])
def test_redacts_for_storage_and_matching(backend: str, mode: str, row: dict[str, Any]) -> None:
    cassette, received = _record(backend, mode, row["paths"], row["recorded"])
    assert received == [row["recorded"].encode()]
    request = cassette[0]["request"]
    assert (request["method"], request["url"]) == ("POST", URL)
    assert {key: request[key] for key in ("body", "text") if key in request} == row["stored"]
    assert _status(backend, cassette, row["paths"], row["recorded"]) == 200
    if "matches" in row:
        assert _status(backend, cassette, row["paths"], row["matches"]) == 200
    assert _status(backend, cassette, row["paths"], row["misses"]) == 404


def test_miss_message_keeps_the_changing_value_out() -> None:
    row = FIXTURE["cases"][0]
    cassette, _ = _record("stdlib", "record", row["paths"], row["recorded"])
    reply = replay_http(cassette, redact_body=row["paths"])(
        HttpRequest("POST", URL, {}, row["misses"].encode())
    )
    message = json.loads(reply.body)["error"]["message"]
    assert "REDACTED" in message
    assert "a1" not in message


@pytest.mark.parametrize("paths", FIXTURE["invalidPaths"], ids=json.dumps)
@pytest.mark.parametrize("family", ["stdlib", "httpx", "httpx2"])
def test_invalid_paths_are_misuse_at_creation(
    family: str, paths: list[str], tmp_path: Path
) -> None:
    path = tmp_path / "c.json"
    write_cassette(path, [])

    def create(mode: str) -> None:
        if family == "stdlib":
            cassette_transport(
                mode=mode,
                path=tmp_path / "c.json",
                inner=lambda _: HttpResponse(200, {}, b""),
                redact_body=paths,
            )
        else:
            module = importlib.import_module(f"trialkit.replay.{family}")
            module.cassette_transport(mode=mode, path=tmp_path / "c.json", redact_body=paths)

    for mode in ("replay", "auto", "record", "live"):
        with pytest.raises(TypeError, match=_MESSAGE):
            create(mode)
    with pytest.raises(TypeError, match=_MESSAGE):
        replay_http([], redact_body=paths)
    with pytest.raises(TypeError, match=_MESSAGE):
        recording_http(lambda _: HttpResponse(200, {}, b""), [], redact_body=paths)
    assert read_cassette(path) == []


@pytest.mark.parametrize("value", ["a.b", [1], [None], {}])
def test_paths_must_be_a_list_of_strings(value: Any) -> None:
    with pytest.raises(TypeError, match="redact_body"):
        replay_http([], redact_body=value)


@pytest.mark.parametrize("row", FIXTURE["keptAsText"], ids=lambda row: row["name"])
def test_json_kept_as_text_is_refused_when_a_path_is_set(row: dict[str, Any]) -> None:
    calls = 0

    def upstream(_: HttpRequest) -> HttpResponse:
        nonlocal calls
        calls += 1
        return HttpResponse(200, {"content-type": "application/json"}, b'"reply"')

    request = HttpRequest("POST", URL, {}, row["body"].encode())
    with pytest.raises(TypeError, match="redact_body"):
        recording_http(upstream, [], redact_body=row["paths"])(request)
    assert calls == 0
    with pytest.raises(TypeError, match="redact_body"):
        replay_http([], redact_body=row["paths"])(request)


def test_json_kept_as_text_stays_text_when_no_path_is_set() -> None:
    cassette, _ = _record("stdlib", "record", [], FIXTURE["keptAsText"][0]["body"])
    assert "text" in cassette[0]["request"]


@pytest.mark.parametrize("family", ["stdlib", "httpx", "httpx2"])
def test_file_backed_setup_redacts_in_record_and_replay(family: str, tmp_path: Path) -> None:
    path = tmp_path / "cassette.json"
    paths = ["metadata.request_id"]

    def body(request_id: str) -> bytes:
        return json.dumps({"metadata": {"request_id": request_id}}).encode()

    if family == "stdlib":
        record = cassette_transport(
            mode="record",
            path=path,
            inner=lambda _: HttpResponse(200, {"content-type": "application/json"}, b'"saved"'),
            redact_body=paths,
        )
        record(HttpRequest("POST", URL, {}, body("first")))
        record.close()
        replay = cassette_transport(mode="replay", path=path, redact_body=paths)
        assert replay(HttpRequest("POST", URL, {}, body("other"))).status == 200
        plain = cassette_transport(mode="replay", path=path)
        assert plain(HttpRequest("POST", URL, {}, body("other"))).status == 404
    else:
        http = importlib.import_module(family)
        module = importlib.import_module(f"trialkit.replay.{family}")
        inner = http.MockTransport(lambda _: http.Response(200, json="saved"))
        with http.Client(
            transport=module.cassette_transport(
                mode="record", path=path, inner=inner, redact_body=paths
            ),
            trust_env=False,
        ) as client:
            client.post(URL, content=body("first"))
        for given, expected in ((paths, 200), ([], 404)):
            with http.Client(
                transport=module.cassette_transport(mode="replay", path=path, redact_body=given),
                trust_env=False,
            ) as client:
                assert client.post(URL, content=body("other")).status_code == expected
    assert "first" not in path.read_text("utf-8")
