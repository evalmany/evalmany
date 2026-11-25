"""The concrete transport bases stay native; matching and recording have one implementation."""

from __future__ import annotations

import asyncio
import importlib
import json
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import Cassette, recording_http, replay_http

HOSTS = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/replay/hosts.json").read_text("utf-8")
)


@pytest.fixture(params=["httpx", "httpx2"])
def backend(request: pytest.FixtureRequest) -> tuple[ModuleType, ModuleType]:
    name = str(request.param)
    return importlib.import_module(name), importlib.import_module(f"trialkit.replay.{name}")


@pytest.mark.parametrize("asynchronous", [False, True])
def test_unrecordable_plain_text_remains_unread_until_the_caller_consumes_it(
    backend: tuple[ModuleType, ModuleType], *, asynchronous: bool
) -> None:
    http, adapter = backend
    cassette: Cassette = []
    response = http.Response(
        200, headers={"content-type": "text/plain"}, stream=http.ByteStream(b"first\nsecond\n")
    )
    transport = adapter.recording_transport(http.MockTransport(lambda _: response), cassette)

    def sync_call() -> None:
        with (
            http.Client(transport=transport, trust_env=False) as client,
            client.stream("GET", "https://model.test/plain") as received,
        ):
            assert received is response
            assert not received.is_stream_consumed
            assert list(received.iter_raw()) == [b"first\nsecond\n"]

    async def async_call() -> None:
        async with (
            http.AsyncClient(transport=transport, trust_env=False) as client,
            client.stream("GET", "https://model.test/plain") as received,
        ):
            assert received is response
            assert not received.is_stream_consumed
            assert [chunk async for chunk in received.aiter_raw()] == [b"first\nsecond\n"]

    if asynchronous:
        asyncio.run(async_call())
    else:
        sync_call()
    assert cassette == []


def test_native_clients_record_idna_2008_and_replay_both_host_forms(
    backend: tuple[ModuleType, ModuleType],
) -> None:
    http, adapter = backend
    calls: list[Any] = []
    cassette: Cassette = []

    def upstream(request: Any) -> Any:
        calls.append(request)
        return http.Response(200, json=HOSTS["reply"])

    with http.Client(
        transport=adapter.recording_transport(http.MockTransport(upstream), cassette),
        trust_env=False,
    ) as client:
        assert client.get(HOSTS["url"]).json() == HOSTS["reply"]
    assert cassette[0]["request"]["url"] == HOSTS["asciiUrl"]
    for url in (HOSTS["url"], HOSTS["asciiUrl"]):
        with http.Client(transport=adapter.replay_transport(cassette), trust_env=False) as client:
            assert client.get(url).content == json.dumps(HOSTS["reply"]).encode()
    assert len(calls) == 1


def test_stdlib_adapters_refuse_unicode_hosts_as_misuse_and_accept_punycode() -> None:
    cassette: Cassette = []
    calls: list[HttpRequest] = []

    def upstream(request: HttpRequest) -> HttpResponse:
        calls.append(request)
        return HttpResponse(200, {"content-type": "application/json"}, b'"punycode"')

    record = recording_http(upstream, cassette)
    with pytest.raises(TypeError, match=r"host must be ASCII.*punycode") as caught:
        record(HttpRequest("GET", HOSTS["url"], {}, b""))
    assert getattr(caught.value, "trialkit", None) == "misuse"
    assert calls == []
    assert record(HttpRequest("GET", HOSTS["asciiUrl"], {}, b"")).body == b'"punycode"'
    replay = replay_http(cassette)
    with pytest.raises(TypeError, match=r"host must be ASCII.*punycode") as caught:
        replay(HttpRequest("GET", HOSTS["url"], {}, b""))
    assert getattr(caught.value, "trialkit", None) == "misuse"
    assert replay(HttpRequest("GET", HOSTS["asciiUrl"], {}, b"")).body == b'"punycode"'
    assert len(calls) == 1


@pytest.mark.parametrize("recording", [False, True])
@pytest.mark.parametrize("url", [HOSTS["url"], "https://\u200d.de/v1/chat/completions"])
def test_stdlib_unicode_refusal_precedes_normalization_and_typescript_cassette_matching(
    url: str, *, recording: bool
) -> None:
    # This is the key and reply that TypeScript records from the shared host case.
    cassette: Cassette = [
        {
            "request": {"method": "GET", "url": HOSTS["asciiUrl"]},
            "responses": [{"status": 200, "body": HOSTS["reply"]}],
        }
    ]
    transport = (
        recording_http(
            lambda _: pytest.fail("a Unicode host or a saved punycode key must not call upstream"),
            cassette,
            mode="auto",
            save=lambda _: pytest.fail("the saved host case must not be saved again"),
        )
        if recording
        else replay_http(cassette)
    )
    with pytest.raises(TypeError, match=r"host must be ASCII.*punycode") as caught:
        transport(HttpRequest("GET", url, {}, b""))
    assert getattr(caught.value, "trialkit", None) == "misuse"
    response = transport(HttpRequest("GET", HOSTS["asciiUrl"], {}, b""))
    assert response.status == 200
    assert json.loads(response.body) == HOSTS["reply"]
    assert len(cassette[0]["responses"]) == 1
