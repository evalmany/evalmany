"""A seeded append cannot change another request in a reopened cassette."""

from __future__ import annotations

import importlib
import json
from contextlib import ExitStack
from pathlib import Path
from typing import Any, cast

import pytest

from trialkit.judge.http import HttpRequest, HttpResponse, HttpTransport
from trialkit.replay import (
    Cassette,
    CassetteEntry,
    CassetteResponse,
    read_cassette,
    recording_http,
    replay_http,
    write_cassette,
)

FIXTURE = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/seeded-append.json").read_bytes()
)


def _native_http(client: Any) -> HttpTransport:
    def send(request: HttpRequest, /) -> HttpResponse:
        response = client.request(request.method, request.url, content=request.body)
        return HttpResponse(response.status_code, response.headers, response.content)

    return send


@pytest.mark.parametrize("family", ["stdlib", "httpx", "httpx2"])
@pytest.mark.parametrize("mode", ["record", "auto"])
@pytest.mark.parametrize("alias", [row["alias"] for row in FIXTURE["cases"]])
def test_seeded_append_isolates_aliases_after_reopening(
    family: str, mode: str, alias: str, tmp_path: Path
) -> None:
    url = FIXTURE["url"]
    seed = cast(CassetteResponse, FIXTURE["seed"])
    live = FIXTURE["live"]
    extra = FIXTURE["extra"]
    expected = FIXTURE["afterFirstCapture"][mode]
    bravo_responses = [seed]
    bravo = cast(
        CassetteEntry,
        {
            "request": {"method": "POST", "url": url, "body": FIXTURE["bravo"]},
            "responses": bravo_responses,
            "extra": extra,
        },
    )
    alpha: CassetteEntry = {
        "request": {
            "method": "POST",
            "url": url,
            "body": bravo if alias == "request.body" else FIXTURE["alpha"],
        },
        "responses": bravo_responses if alias == "responses" else [seed],
    }
    cassette = [alpha, bravo]
    path = tmp_path / "cassette.json"
    upstream_calls = saves = 0

    def post(body: object) -> HttpRequest:
        return HttpRequest("POST", url, {}, json.dumps(body).encode())

    alpha_request = post(alpha["request"]["body"])
    bravo_request = post(bravo["request"]["body"])

    def upstream(request: HttpRequest, /) -> HttpResponse:
        nonlocal upstream_calls
        upstream_calls += 1
        assert request.body in (bravo_request.body, alpha_request.body)
        answer = live["body"] if request.body == bravo_request.body else "answer-alpha"
        return HttpResponse(
            live["status"], {"content-type": "application/json"}, json.dumps(answer).encode()
        )

    def save(changed: Cassette) -> None:
        nonlocal saves
        saves += 1
        assert changed is cassette
        write_cassette(path, changed)

    with ExitStack() as clients:
        if family == "stdlib":
            record = recording_http(upstream, cassette, mode=mode, save=save)
        else:
            native = importlib.import_module(family)
            integration = importlib.import_module(f"trialkit.replay.{family}")

            def handler(request: Any) -> Any:
                response = upstream(
                    HttpRequest(request.method, str(request.url), request.headers, request.content)
                )
                return native.Response(
                    response.status, headers=response.headers, content=response.body
                )

            transport = integration.recording_transport(
                native.MockTransport(handler), cassette, mode=mode, save=save
            )
            record = _native_http(clients.enter_context(native.Client(transport=transport)))

        assert cassette[1] is bravo
        if mode == "auto":
            assert json.loads(record(bravo_request).body) == FIXTURE["seed"]["body"]
            assert cassette[1] is bravo
        assert json.loads(record(bravo_request).body) == live["body"]
        assert upstream_calls == saves == 1

        reopened = read_cassette(path)
        if family == "stdlib":
            replay = replay_http(reopened)
        else:
            transport = integration.replay_transport(reopened)
            replay = _native_http(clients.enter_context(native.Client(transport=transport)))

        if alias == "request.body":
            altered = replay(post({**bravo, "responses": reopened[1]["responses"]}))
            assert altered.status == 404, altered.body
        assert json.loads(replay(alpha_request).body) == FIXTURE["seed"]["body"]
        exhausted = replay(alpha_request)
        assert exhausted.status == 404, exhausted.body
        assert [json.loads(replay(bravo_request).body) for _ in expected] == expected
        assert replay(bravo_request).status == 404

        owned = cassette[1]
        replies = owned["responses"]
        assert json.loads(record(bravo_request).body) == live["body"]
        assert upstream_calls == saves == 2
        assert cassette[1] is owned
        assert cassette[1]["responses"] is replies
        assert len(replies) == len(expected) + 1
        assert cassette[0] is alpha

        if alias == "request.body":
            if mode == "auto":
                assert json.loads(record(alpha_request).body) == FIXTURE["seed"]["body"]
            assert json.loads(record(alpha_request).body) == "answer-alpha"
            final = replay_http(read_cassette(path))
            if mode == "auto":
                assert json.loads(final(alpha_request).body) == FIXTURE["seed"]["body"]
            assert json.loads(final(alpha_request).body) == "answer-alpha"

    assert [len(row["responses"]) for row in reopened] == [1, len(expected)]
    assert reopened[1].get("extra") == extra
    assert cassette[1] is not bravo
    assert cassette[1]["responses"] is not bravo_responses
    assert cassette[1]["responses"][0] is not seed
    assert cassette[1]["responses"][0] == (seed if mode == "auto" else live)
    assert bravo["responses"] is bravo_responses
    assert bravo_responses == [seed]
