"""The concrete transport bases stay native; matching and recording have one implementation."""

from __future__ import annotations

import asyncio
import json
from http import HTTPStatus
from pathlib import Path
from traceback import walk_tb
from types import ModuleType
from typing import Any

import pytest

from python.replay.tests.support import FAMILIES, native_backend
from trialkit.core import InfrastructureError
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import Cassette, cassette_saver, read_cassette, recording_http, replay_http

FIXTURES = Path(__file__).resolve().parents[3] / "spec/fixtures/replay"
HOSTS = json.loads((FIXTURES / "hosts.json").read_bytes())
MEDIA = json.loads((FIXTURES / "response-media.json").read_bytes())


@pytest.fixture(params=FAMILIES)
def backend(request: pytest.FixtureRequest) -> tuple[ModuleType, ModuleType]:
    return native_backend(str(request.param))


@pytest.mark.parametrize("media", ["application/json", "text/event-stream"])
def test_native_enum_status_round_trips_as_an_integer(
    backend: tuple[ModuleType, ModuleType], media: str, tmp_path: Path
) -> None:
    http, adapter = backend
    url = "https://model.test/"
    path = tmp_path / "cassette.json"
    rows: Cassette = []
    response = http.Response(HTTPStatus.OK, headers={"content-type": media}, content=b"42")
    transport = adapter.recording_transport(
        http.MockTransport(lambda _: response), rows, save=cassette_saver(path)
    )
    with http.Client(transport=transport) as client:
        assert client.get(url) is response
    assert response.status_code is HTTPStatus.OK
    assert type(rows[0]["responses"][0]["status"]) is int
    for cassette in (rows, read_cassette(path)):
        with http.Client(transport=adapter.replay_transport(cassette)) as client:
            assert client.get(url).content == b"42"


@pytest.mark.parametrize("asynchronous", [False, True])
def test_native_transport_context_delegates_entry_and_exit(
    backend: tuple[ModuleType, ModuleType], *, asynchronous: bool
) -> None:
    http, adapter = backend
    base = http.AsyncBaseTransport if asynchronous else http.BaseTransport
    events: list[object] = []
    marker = ValueError("unwind client context")

    class Inner(base):  # type: ignore[valid-type, misc]  # native base comes from the test backend
        def __enter__(self) -> Inner:
            events.append("enter")
            return self

        async def __aenter__(self) -> Inner:
            return self.__enter__()

        def __exit__(self, *exc: object) -> None:
            assert exc[0] is ValueError
            assert exc[2] is not None
            events.extend(("exit", exc[1]))

        async def __aexit__(self, *exc: object) -> None:
            self.__exit__(*exc)

        def close(self) -> None:
            events.append("explicit close")

        async def aclose(self) -> None:
            self.close()

        def handle_request(self, request: Any) -> Any:
            assert events == ["enter"]
            events.append("send")
            return http.Response(200, json="ok")

        async def handle_async_request(self, request: Any) -> Any:
            return self.handle_request(request)

    async def run() -> None:
        async with http.AsyncClient(transport=adapter.recording_transport(Inner(), [])) as client:
            assert (await client.get("https://model.test/")).json() == "ok"
            raise marker

    def send() -> None:
        if asynchronous:
            asyncio.run(run())
            return
        with http.Client(transport=adapter.recording_transport(Inner(), [])) as client:
            assert client.get("https://model.test/").json() == "ok"
            raise marker

    with pytest.raises(ValueError, match="unwind client context") as caught:
        send()
    assert caught.value is marker
    assert events == ["enter", "send", "exit", marker]

    transport = adapter.recording_transport(Inner(), [])
    if asynchronous:
        asyncio.run(transport.aclose())
    else:
        transport.close()
    assert events[-1] == "explicit close"


@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize(
    ("status", "content_types", "body"),
    [
        (200, (b"text/plain",), b"first\nsecond\n"),
        (503, (b"application/json",), b"{}"),
        (200, (MEDIA["contentType"].encode("latin-1"),), MEDIA["body"].encode("utf-8")),
        (200, (b"text/event-stream; note=\x00",), b"data: ok\n\n"),
        (200, (b"application/json", b"text/plain"), b"{}"),
        (200, (b"text/plain", b"application/json"), b"{}"),
        (200, (b"text/event-stream", b"text/plain"), b"data: ok\n\n"),
        pytest.param(
            200,
            (b"text/plain", b"application/problem+json"),
            b"{}",
            id="conflicting-json-suffix",
        ),
        pytest.param(
            200,
            (b"application/json; charset=utf-8", b"text/plain"),
            b"{}",
            id="conflict-after-parameters",
        ),
        pytest.param(
            200,
            (b"text/plain, application/problem+json",),
            b"{}",
            id="combined-media-is-not-a-type",
        ),
    ],
    ids=[
        "plain",
        "status",
        "NEL",
        "NUL",
        "json-first",
        "json-last",
        "stream-first",
        "conflicting-json-suffix",
        "conflict-after-parameters",
        "combined-media-is-not-a-type",
    ],
)
def test_unrecordable_responses_remain_unread(
    backend: tuple[ModuleType, ModuleType],
    status: int,
    content_types: tuple[bytes, ...],
    body: bytes,
    *,
    asynchronous: bool,
) -> None:
    http, adapter = backend
    cassette: Cassette = []
    response = http.Response(
        status,
        headers=[(b"content-type", value) for value in content_types],
        stream=http.ByteStream(body),
    )
    transport = adapter.recording_transport(
        http.MockTransport(lambda _: response),
        cassette,
        save=lambda _: pytest.fail("must not save"),
    )

    def sync_call() -> None:
        with (
            http.Client(transport=transport, trust_env=False) as client,
            client.stream("GET", "https://model.test/plain") as received,
        ):
            assert received is response
            assert not received.is_stream_consumed
            assert list(received.iter_raw()) == [body]

    async def async_call() -> None:
        async with (
            http.AsyncClient(transport=transport, trust_env=False) as client,
            client.stream("GET", "https://model.test/plain") as received,
        ):
            assert received is response
            assert not received.is_stream_consumed
            assert [chunk async for chunk in received.aiter_raw()] == [body]

    if asynchronous:
        asyncio.run(async_call())
    else:
        sync_call()
    assert cassette == []


@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("repeat", [False, True])
@pytest.mark.parametrize("media", [b"application/json", b"application/problem+json"])
def test_compatible_native_json_content_types_record(
    backend: tuple[ModuleType, ModuleType], media: bytes, *, asynchronous: bool, repeat: bool
) -> None:
    http, adapter = backend
    headers = [(b"content-type", media)]
    if repeat:
        headers.append((b"Content-Type", b" " + media.upper() + b" ; charset=utf-8"))
    response = http.Response(200, headers=headers, stream=http.ByteStream(b'{"ok":true}'))
    cassette: Cassette = []
    saved: list[int] = []
    transport = adapter.recording_transport(
        http.MockTransport(lambda _: response), cassette, save=lambda _: saved.append(1)
    )
    request = http.Request("GET", "https://model.test/json")
    live = (
        asyncio.run(transport.handle_async_request(request))
        if asynchronous
        else transport.handle_request(request)
    )
    assert live is response
    assert live.json() == {"ok": True}
    assert response.is_stream_consumed
    assert cassette[0]["responses"] == [{"status": 200, "body": {"ok": True}}]
    assert saved == [1]


@pytest.mark.parametrize("family", ["stdlib", *FAMILIES])
@pytest.mark.parametrize("coalesced", [False, True])
@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("row", MEDIA["repeated"], ids=lambda row: row["name"])
def test_response_media_agreement_is_independent_of_header_representation(
    family: str, row: dict[str, Any], *, coalesced: bool, reverse: bool
) -> None:
    fields = row["fields"]
    values = fields[::-1] if reverse else fields
    body = row["body"].encode()
    recordable = row["record"]
    headers = (
        {"content-type": ", ".join(values)}
        if coalesced
        else {"Content-Type": values[0], "CONTENT-TYPE": values[1]}
    )
    url = "https://model.test/json"
    rows: Cassette = []
    saves: list[Cassette] = []
    if family == "stdlib":
        source = HttpResponse(200, headers, body)
        record = recording_http(lambda _: source, rows, save=saves.append)
        assert record(HttpRequest("GET", url, {}, b"")) is source
    else:
        http, adapter = native_backend(family)
        response = http.Response(200, headers=headers, stream=http.ByteStream(body))
        transport = adapter.recording_transport(
            http.MockTransport(lambda _: response), rows, save=saves.append
        )
        live = transport.handle_request(http.Request("GET", url))
        if recordable:
            assert live.content == body
        else:
            assert live is response
            assert not response.is_stream_consumed
            response.close()
        transport.close()
    assert len(rows) == int(recordable)
    assert saves == ([rows] if recordable else [])


@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize(
    "error_type", [OSError, asyncio.CancelledError, KeyboardInterrupt, SystemExit]
)
def test_native_transport_shutdown_preserves_the_owned_failure(
    backend: tuple[ModuleType, ModuleType], error_type: type[BaseException], *, asynchronous: bool
) -> None:
    http, adapter = backend
    inner = http.MockTransport(lambda _: pytest.fail("shutdown must not send a request"))
    closes: list[str] = []
    failure = error_type("upstream close")

    def close() -> None:
        closes.append("sync")
        raise failure

    async def aclose() -> None:
        closes.append("async")
        raise failure

    inner.close = close
    inner.aclose = aclose
    transport = adapter.recording_transport(inner, [])
    expected = InfrastructureError if isinstance(failure, Exception) else error_type
    if asynchronous:
        with pytest.raises(expected) as caught:
            asyncio.run(transport.aclose())
    else:
        with pytest.raises(expected) as caught:
            transport.close()
    assert closes == ["async" if asynchronous else "sync"]
    if isinstance(failure, Exception):
        assert caught.value.__cause__ is None
        assert "OSError: upstream close" in str(caught.value)
    else:
        assert caught.value is failure


@pytest.mark.parametrize("asynchronous", [False, True])
def test_blocked_native_save_retries_do_not_accumulate_traceback_frames(
    backend: tuple[ModuleType, ModuleType], *, asynchronous: bool
) -> None:
    http, adapter = backend
    failure = OSError("full disk")
    rows: Cassette = []
    calls: list[int] = []
    saves: list[int] = []

    def upstream(_: Any) -> Any:
        calls.append(1)
        return http.Response(200, json="live")

    def save(_: Cassette) -> None:
        saves.append(1)
        raise failure

    async def async_save(cassette: Cassette) -> None:
        save(cassette)

    transport = adapter.recording_transport(
        http.MockTransport(upstream), rows, save=async_save if asynchronous else save
    )

    async def attempt() -> Any:
        request = http.Request("GET", "https://model.test/retained")
        if asynchronous:
            return await transport.handle_async_request(request)
        return transport.handle_request(request)

    async def run() -> None:
        assert (await attempt()).json() == "live"
        with pytest.raises(InfrastructureError) as first:
            await attempt()
        assert first.value.__cause__ is None
        assert "OSError: full disk" in str(first.value)
        depths = []
        for _ in range(24):
            with pytest.raises(InfrastructureError) as retry:
                await attempt()
            assert retry.value is not first.value
            assert str(retry.value) == str(first.value)
            assert retry.value.__cause__ is None
            depths.append(sum(1 for _ in walk_tb(retry.value.__traceback__)))
        assert len(set(depths)) == 1

    asyncio.run(run())
    assert calls == saves == [1]
    assert len(rows[0]["responses"]) == 1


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
