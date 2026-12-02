"""Stream header values map each octet to the same Latin-1 code point in JSON."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any, cast

import pytest

from python.replay.tests.support import FAMILIES, ByteChunks, native_backend
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import Cassette, read_cassette, recording_http, replay_http
from trialkit.replay._types import _StreamResponse


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("buffered", [False, True])
@pytest.mark.parametrize("parameter", [b"\xe9", b"\xc3\xa9"])
def test_non_ascii_header_octets_round_trip(
    family: str, parameter: bytes, *, asynchronous: bool, buffered: bool
) -> None:
    client, integration = native_backend(family)
    header = b'text/event-stream; note="' + parameter + b'"'
    body = b"data: ok\n\n"
    rows: Cassette = []

    def upstream(_: Any) -> Any:
        return client.Response(
            200,
            headers=[(b"content-type", header)],
            **({"content": body} if buffered else {"stream": ByteChunks([body])}),
        )

    record = integration.recording_transport(client.MockTransport(upstream), rows)
    if asynchronous:
        # Construct replay only after recording populated the cassette.
        async def roundtrip() -> None:
            async with client.AsyncClient(transport=record) as native:
                assert (await native.get("https://model.test/stream")).content == body
            async with client.AsyncClient(transport=integration.replay_transport(rows)) as native:
                response = await native.get("https://model.test/stream")
                assert response.content == body
                assert response.headers.raw == [(b"content-type", header)]

        asyncio.run(roundtrip())
    else:
        with client.Client(transport=record) as native:
            assert native.get("https://model.test/stream").content == body
        with client.Client(transport=integration.replay_transport(rows)) as native:
            response = native.get("https://model.test/stream")
            assert response.content == body
            assert response.headers.raw == [(b"content-type", header)]
    stored = cast(_StreamResponse, rows[0]["responses"][0])
    assert "chunks" in stored
    assert stored["headers"] == {"content-type": header.decode("latin-1")}


@pytest.mark.parametrize("family", FAMILIES)
def test_reads_shared_header_octet_fixture(family: str) -> None:
    client, integration = native_backend(family)
    rows = read_cassette(Path(__file__).parents[3] / "spec/fixtures/replay/header-octets.json")
    with client.Client(transport=integration.replay_transport(rows)) as native:
        response = native.get("https://model.test/stream")
        assert response.content == b"data: ok\n\n"
        assert response.headers.raw == [(b"content-type", b'text/event-stream; note="\xe9"')]


REQUEST_HEADERS = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/request-header-octets.json").read_bytes()
)


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("mode", ["record", "auto"])
def test_selected_request_octets_ignore_other_headers(
    family: str, mode: str, *, asynchronous: bool
) -> None:
    client, integration = native_backend(family)
    fixture = REQUEST_HEADERS
    name = fixture["name"].encode("ascii")
    rows: Cassette = []

    def headers_for(row: Any, *, ignored: bool = False, reverse: bool = False) -> Any:
        values = row["octets"][::-1] if reverse else row["octets"]
        headers = [(name, bytes(value)) for value in values]
        if ignored:
            headers.append(
                (fixture["ignored"]["name"].encode("ascii"), bytes(fixture["ignored"]["octets"]))
            )
        return headers

    def upstream(request: Any) -> Any:
        reply = ",".join(value.hex() for key, value in request.headers.raw if key.lower() == name)
        return client.Response(200, json=reply)

    record = integration.recording_transport(
        client.MockTransport(upstream), rows, mode=mode, match_headers=[fixture["name"]]
    )

    async def roundtrip() -> None:
        async with client.AsyncClient(transport=record) as native:
            for row in fixture["cases"]:
                response = await native.get(fixture["url"], headers=headers_for(row))
                assert response.json() == row["reply"]
        for ignored in (False, True):
            replay = integration.replay_transport(rows, match_headers=[fixture["name"]])
            async with client.AsyncClient(transport=replay) as native:
                response = await native.get(
                    fixture["url"], headers=headers_for(fixture["cases"][0], reverse=True)
                )
                assert response.status_code == 404
                for row in reversed(fixture["cases"]):
                    response = await native.get(
                        fixture["url"], headers=headers_for(row, ignored=ignored)
                    )
                    assert response.json() == row["reply"]

    if asynchronous:
        asyncio.run(roundtrip())
    else:
        with client.Client(transport=record) as native:
            for row in fixture["cases"]:
                assert native.get(fixture["url"], headers=headers_for(row)).json() == row["reply"]
        for ignored in (False, True):
            replay = integration.replay_transport(rows, match_headers=[fixture["name"]])
            with client.Client(transport=replay) as native:
                response = native.get(
                    fixture["url"], headers=headers_for(fixture["cases"][0], reverse=True)
                )
                assert response.status_code == 404
                for row in reversed(fixture["cases"]):
                    response = native.get(fixture["url"], headers=headers_for(row, ignored=ignored))
                    assert response.json() == row["reply"]
    assert [row["request"].get("headers") for row in rows] == [
        {fixture["name"]: row["value"]} for row in fixture["cases"]
    ]


def test_stdlib_uses_the_shared_latin1_request_header_representation() -> None:
    fixture = REQUEST_HEADERS
    rows: Cassette = []

    def upstream(request: HttpRequest) -> HttpResponse:
        row = next(
            row for row in fixture["cases"] if request.headers[fixture["name"]] == row["value"]
        )
        return HttpResponse(
            200, {"content-type": "application/json"}, json.dumps(row["reply"]).encode()
        )

    record = recording_http(upstream, rows, match_headers=[fixture["name"]])
    for row in fixture["cases"]:
        record(HttpRequest("GET", fixture["url"], {fixture["name"]: row["value"]}, b""))
    for ignored in (False, True):
        replay = replay_http(rows, match_headers=[fixture["name"]])
        for row in reversed(fixture["cases"]):
            headers = {fixture["name"]: row["value"]}
            if ignored:
                headers[fixture["ignored"]["name"]] = bytes(fixture["ignored"]["octets"]).decode(
                    "latin-1"
                )
            response = replay(HttpRequest("GET", fixture["url"], headers, b""))
            assert json.loads(response.body) == row["reply"]


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("mode", ["replay", "record", "auto"])
def test_ignored_non_ascii_header_names_do_not_block_selected_values(
    family: str, mode: str, *, asynchronous: bool
) -> None:
    client, integration = native_backend(family)
    url = "https://model.test/tenant"
    rows: Cassette = [
        {
            "request": {"method": "GET", "url": url, "headers": {"x-tenant": "é"}},
            "responses": [{"status": 200, "body": "saved"}],
        }
    ]
    calls = 0

    def upstream(_: Any) -> Any:
        nonlocal calls
        calls += 1
        return client.Response(200, json="live")

    transport = (
        integration.replay_transport(rows, match_headers=["x-tenant"])
        if mode == "replay"
        else integration.recording_transport(
            client.MockTransport(upstream), rows, mode=mode, match_headers=["x-tenant"]
        )
    )
    request = client.Request("GET", url, headers=[(b"X-Tenant", b"\xe9"), (b"\xff", b"\xfe")])
    expected = "live" if mode == "record" else "saved"
    if asynchronous:

        async def call() -> None:
            async with transport:
                response = await transport.handle_async_request(request)
                await response.aread()
                assert response.json() == expected
                await response.aclose()

        asyncio.run(call())
    else:
        with transport:
            response = transport.handle_request(request)
            response.read()
            assert response.json() == expected
            response.close()
    assert calls == (1 if mode == "record" else 0)
    assert rows[0]["request"]["headers"] == {"x-tenant": "é"}
    assert len(rows) == 1
    assert [reply.get("body") for reply in rows[0]["responses"]] == (
        ["saved", "live"] if mode == "record" else ["saved"]
    )


@pytest.mark.parametrize("mode", ["replay", "auto", "record"])
@pytest.mark.parametrize(
    ("name", "ambiguous"),
    [
        ("x-tenant", {"X-Tenant": "red", "x-tenant": "tail"}),
        (
            "content-type",
            {"x-tenant": "tail", "Content-Type": "text/plain", "content-type": "text/plain"},
        ),
    ],
)
def test_stdlib_requires_one_precombined_selected_value(
    mode: str, name: str, ambiguous: dict[str, str]
) -> None:
    url = "https://model.test/tenant"
    values = ("red, tail", "tail")
    rows: Cassette = [
        {
            "request": {"method": "GET", "url": url, "headers": {"x-tenant": value}},
            "responses": [{"status": 200, "body": value}],
        }
        for value in values
    ]
    calls: list[HttpRequest] = []
    saves: list[int] = []

    def upstream(request: HttpRequest) -> HttpResponse:
        calls.append(request)
        return HttpResponse(200, {"content-type": "application/json"}, b'"live"')

    transport = (
        replay_http(rows, match_headers=["x-tenant"])
        if mode == "replay"
        else recording_http(
            upstream,
            rows,
            mode=mode,
            match_headers=["x-tenant"],
            save=lambda _: saves.append(1),
        )
    )
    with pytest.raises(TypeError, match=rf"{name}.*precombine") as caught:
        transport(HttpRequest("GET", url, ambiguous, b""))
    assert getattr(caught.value, "trialkit", None) == "misuse"
    assert not calls
    assert not saves
    assert [len(row["responses"]) for row in rows] == [1, 1]
    for value in values:
        combined = HttpRequest("GET", url, {"X-Tenant": value, "Content-Type": "text/plain"}, b"")
        reply = transport(combined)
        assert json.loads(reply.body) == ("live" if mode == "record" else value)
        if mode == "record":
            assert calls[-1] is combined
