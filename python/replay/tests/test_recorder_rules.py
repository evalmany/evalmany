"""The stdlib, httpx and httpx2 recorders apply one set of recording rules."""

from __future__ import annotations

import asyncio
import gzip
import inspect
import json
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from python.replay.tests.support import FAMILIES, ByteChunks, native_backend
from trialkit.core import InfrastructureError
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import (
    Cassette,
    _state,
    cassette_transport,
    recording_http,
    replay_http,
    write_cassette,
)

URL = "https://model.test/v1"
KINDS = ("stdlib", *FAMILIES)
HEAD_REPLIES = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/head-reply.json").read_bytes()
)


@dataclass
class Exchange:
    """What a recorder returned for one reply, and what it recorded."""

    body: bytes
    rows: Cassette
    saves: list[int]
    again: Callable[[], bytes]


def exchange(
    kind: str, headers: dict[str, str], body: bytes, *, method: str = "GET", status: int = 200
) -> Exchange:
    """Send one request through a recorder of the kind; the reply to `/again` is `live`."""
    rows: Cassette = []
    saves: list[int] = []
    if kind == "stdlib":

        def upstream(request: HttpRequest) -> HttpResponse:
            if request.url.endswith("/again"):
                return HttpResponse(200, {"content-type": "text/plain"}, b"live")
            return HttpResponse(status, headers, body)

        record = recording_http(upstream, rows, save=lambda cassette: saves.append(len(cassette)))
        return Exchange(
            record(HttpRequest(method, URL, {}, b"")).body,
            rows,
            saves,
            lambda: record(HttpRequest("GET", URL + "/again", {}, b"")).body,
        )
    http, adapter = native_backend(kind)

    def handler(request: Any) -> Any:
        if request.url.path.endswith("/again"):
            return http.Response(200, text="live")
        if "content-encoding" not in headers:
            return http.Response(status, headers=headers, content=body)
        # An upstream that already read its reply: only then does the response count wire bytes.
        reply = http.Response(status, headers=headers, stream=ByteChunks([body]))
        reply.read()
        return reply

    transport = adapter.recording_transport(
        http.MockTransport(handler), rows, save=lambda cassette: saves.append(len(cassette))
    )
    return Exchange(
        transport.handle_request(http.Request(method, URL)).read(),
        rows,
        saves,
        lambda: transport.handle_request(http.Request("GET", URL + "/again")).read(),
    )


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("row", HEAD_REPLIES, ids=lambda row: row["name"])
def test_a_head_reply_is_never_recorded(kind: str, row: dict[str, str]) -> None:
    result = exchange(kind, {"content-type": row["media"]}, row["body"].encode(), method="HEAD")
    assert result.rows == []
    assert result.saves == []
    assert result.again() == b"live"


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("status", [204, 205])
@pytest.mark.parametrize("media", ["application/json", "text/event-stream"])
def test_a_reply_with_no_content_status_is_never_recorded(
    kind: str, status: int, media: str
) -> None:
    result = exchange(kind, {"content-type": media}, b"", status=status)
    assert result.rows == []
    assert result.saves == []


@pytest.mark.parametrize("kind", KINDS)
@pytest.mark.parametrize("body", [b"", b"\xef\xbb\xbf"], ids=["empty", "byte-order-mark"])
def test_an_empty_json_reply_is_skipped_not_a_failure(kind: str, body: bytes) -> None:
    result = exchange(kind, {"content-type": "application/json"}, body)
    assert result.rows == []
    assert result.again() == b"live"


@pytest.mark.parametrize("kind", FAMILIES)
@pytest.mark.parametrize("media", ["application/json", "text/event-stream"])
def test_a_reply_over_the_cap_is_returned_live_and_not_recorded(
    kind: str, media: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(_state, "MAX_STREAM_BYTES", 8)
    body = b'{"data":"over the cap"}' if media == "application/json" else b"data: over the cap\n\n"
    result = exchange(kind, {"content-type": media}, body)
    assert result.body == body
    assert result.rows == []
    assert result.saves == []


@pytest.mark.parametrize("kind", FAMILIES)
def test_a_native_reply_read_before_capture_obeys_the_raw_read_cap(
    kind: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    body = b'{"ok":1}'
    wire = gzip.compress(body)
    assert len(wire) > len(body)
    monkeypatch.setattr(_state, "MAX_RAW_STREAM_BYTES", len(wire) - 1)
    result = exchange(kind, {"content-type": "application/json", "content-encoding": "gzip"}, wire)
    assert result.body == body
    assert result.rows == []
    with pytest.raises(InfrastructureError, match="raw-read cap"):
        result.again()


@pytest.mark.parametrize(
    ("reply", "diagnostic"),
    [
        (b'{"data":"over the cap"}', "decoded-response cap"),
        (b'"\xff"', "UnicodeDecodeError"),
        (b"{", "JSONDecodeError"),
    ],
    ids=["over-cap", "invalid-utf8", "invalid-json"],
)
def test_a_file_recorder_reports_capture_errors_at_the_next_call_and_close(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reply: bytes, diagnostic: str
) -> None:
    monkeypatch.setattr(_state, "MAX_STREAM_BYTES", 8)
    path = tmp_path / "cassette.json"
    record = cassette_transport(
        mode="record",
        path=path,
        inner=lambda _: HttpResponse(200, {"content-type": "application/json"}, reply),
    )
    assert record(HttpRequest("GET", URL, {}, b"")).body == reply
    with pytest.raises(InfrastructureError, match=diagnostic) as next_call:
        record(HttpRequest("GET", URL, {}, b""))
    with pytest.raises(InfrastructureError, match=diagnostic) as closed:
        record.close()
    assert str(next_call.value) == str(closed.value)
    assert str(next_call.value).startswith("cassette_transport: ")
    assert not path.exists()


def _stdlib_upstream(_: HttpRequest) -> HttpResponse:
    raise AssertionError("misuse must not reach upstream")


@pytest.mark.parametrize("family", FAMILIES)
def test_native_misuse_errors_name_the_function_the_caller_used(
    family: str, tmp_path: Path
) -> None:
    http, adapter = native_backend(family)
    path = tmp_path / "cassette.json"
    upstream = http.MockTransport(lambda _: http.Response(200))
    calls: dict[str, Callable[[], object]] = {
        "recording_transport": lambda: adapter.recording_transport(
            upstream, [], match_headers="x-tenant"
        ),
        "replay_transport": lambda: adapter.replay_transport([], match_headers="x-tenant"),
        "cassette_transport": lambda: adapter.cassette_transport(
            mode="record", path=path, inner=upstream, match_headers="x-tenant"
        ),
        "cassette_async_transport": lambda: adapter.cassette_async_transport(
            mode="record", path=path, inner=upstream, match_headers="x-tenant"
        ),
    }
    for name, call in calls.items():
        with pytest.raises(TypeError, match=f"^{name}: match_headers must be a list or tuple"):
            call()


def test_stdlib_misuse_errors_name_the_function_the_caller_used(tmp_path: Path) -> None:
    path = tmp_path / "cassette.json"
    calls: dict[str, Callable[[], object]] = {
        "recording_http": lambda: recording_http(_stdlib_upstream, [], match_headers="x-tenant"),
        "replay_http": lambda: replay_http([], match_headers="x-tenant"),
        "cassette_transport": lambda: cassette_transport(
            mode="record", path=path, inner=_stdlib_upstream, match_headers="x-tenant"
        ),
    }
    for name, call in calls.items():
        with pytest.raises(TypeError, match=f"^{name}: match_headers must be a list or tuple"):
            call()


def _json_upstream(body: bytes) -> Callable[[HttpRequest], HttpResponse]:
    return lambda _: HttpResponse(200, {"content-type": "application/json"}, body)


@pytest.mark.parametrize("kind", ["invalid-json", "invalid-utf8", "over-cap", "save"])
def test_recording_http_raises_and_latches_the_first_failure(
    kind: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    upstream_calls: list[HttpRequest] = []
    saves: list[Cassette] = []
    rows: Cassette = []
    body = {"invalid-json": b"{", "invalid-utf8": b'"\xff"', "over-cap": b'"over"', "save": b"1"}[
        kind
    ]
    if kind == "over-cap":
        monkeypatch.setattr(_state, "MAX_STREAM_BYTES", 4)

    def upstream(request: HttpRequest) -> HttpResponse:
        upstream_calls.append(request)
        return _json_upstream(body)(request)

    def save(cassette: Cassette) -> None:
        saves.append(cassette)
        raise OSError("disk full")

    record = recording_http(upstream, rows, mode="auto", save=save)
    request = HttpRequest("GET", URL, {}, b"")
    expected = (
        "cannot save cassette: OSError: disk full" if kind == "save" else "cannot capture response"
    )
    with pytest.raises(InfrastructureError, match=expected) as first:
        record(request)
    for later in (request, HttpRequest("GET", URL + "/again", {}, b"")):
        with pytest.raises(InfrastructureError) as next_call:
            record(later)
        assert str(next_call.value) == str(first.value)
    assert upstream_calls == [request]
    assert (len(rows), len(saves)) == ((1, 1) if kind == "save" else (0, 0))


def test_a_stdlib_save_that_returns_an_awaitable_is_misuse_and_closed() -> None:
    created: list[Any] = []

    def save(_: Cassette) -> Any:
        created.append(asyncio.sleep(0))
        return created[0]

    record = recording_http(_json_upstream(b'"ok"'), [], save=save)
    with pytest.raises(TypeError, match=r"^recording_http: save must return synchronously"):
        record(HttpRequest("GET", URL, {}, b""))
    assert inspect.getcoroutinestate(created[0]) == inspect.CORO_CLOSED


@pytest.mark.parametrize("family", FAMILIES)
def test_cancelling_an_async_save_propagates_and_fails_the_next_request(family: str) -> None:
    http, adapter = native_backend(family)

    async def run() -> None:
        started = asyncio.Event()

        async def save(_: Cassette) -> None:
            started.set()
            await asyncio.Event().wait()

        transport = adapter.recording_transport(
            http.MockTransport(lambda _: http.Response(200, json="ok")), [], save=save
        )
        task = asyncio.create_task(transport.handle_async_request(http.Request("GET", URL)))
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        with pytest.raises(InfrastructureError, match="cannot save cassette"):
            await transport.handle_async_request(http.Request("GET", URL + "/again"))

    asyncio.run(run())


@pytest.mark.parametrize("family", FAMILIES)
def test_native_errors_raised_during_a_request_name_the_function_the_caller_used(
    family: str, tmp_path: Path
) -> None:
    http, adapter = native_backend(family)
    path = tmp_path / "cassette.json"
    write_cassette(path, [])

    def reply(*_: Any) -> Any:
        return http.Response(200)

    async def async_reply(*_: Any) -> Any:
        return http.Response(200)

    # One-sided transports: the check on the client kind can only fail for these.
    sync_only = type("SyncOnly", (http.BaseTransport,), {"handle_request": reply})
    async_only = type(
        "AsyncOnly", (http.AsyncBaseTransport,), {"handle_async_request": async_reply}
    )

    streamed = http.Request("POST", URL, content=iter([b"body"]))

    async def run() -> dict[str, BaseException]:
        found: dict[str, BaseException] = {}
        wrong_kind = {
            "recording_transport": adapter.recording_transport(sync_only(), []),
            "cassette_transport": adapter.cassette_transport(
                mode="record", path=tmp_path / "new.json", inner=sync_only()
            ),
        }
        for name, transport in wrong_kind.items():
            with pytest.raises(TypeError) as caught:
                await transport.handle_async_request(http.Request("GET", URL))
            found[name] = caught.value
        async_record = adapter.cassette_async_transport(
            mode="record", path=tmp_path / "other.json", inner=async_only()
        )
        with pytest.raises(TypeError) as caught:
            async_record.handle_request(http.Request("GET", URL))
        found["cassette_async_transport"] = caught.value
        replayers = {
            "replay_transport": adapter.replay_transport([]),
            "cassette_transport ": adapter.cassette_transport(mode="replay", path=path),
            "cassette_async_transport ": adapter.cassette_async_transport(mode="replay", path=path),
        }
        for name, transport in replayers.items():
            with pytest.raises(TypeError) as caught:
                transport.handle_request(streamed)
            found[name] = caught.value
        return found

    for name, error in asyncio.run(run()).items():
        assert str(error).startswith(f"{name.strip()}: "), (name, str(error))


def test_stdlib_errors_raised_during_a_request_name_the_function_the_caller_used(
    tmp_path: Path,
) -> None:
    path = tmp_path / "cassette.json"
    write_cassette(path, [])
    request = HttpRequest("GET", URL, {"X-Tenant": "a", "x-tenant": "b"}, b"")
    transports = {
        "recording_http": recording_http(_stdlib_upstream, [], match_headers=["x-tenant"]),
        "replay_http": replay_http([], match_headers=["x-tenant"]),
        "cassette_transport": cassette_transport(
            mode="replay", path=path, match_headers=["x-tenant"]
        ),
    }
    for name, transport in transports.items():
        with pytest.raises(TypeError, match=f"^{name}: repeated header"):
            transport(request)
