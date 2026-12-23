"""File-backed transport behavior shared with TypeScript's Node helper."""

from __future__ import annotations

import asyncio
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from typing import Any

import pytest

import trialkit.replay as replay
from python.replay.tests.support import FAMILIES, native_backend
from trialkit.core import InfrastructureError
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import CassetteEntry, read_cassette, write_cassette

_SETUP = json.loads((Path(__file__).parents[3] / "spec/fixtures/replay/setup.json").read_bytes())
_URL = "https://model.test/"
_REQUEST = HttpRequest("GET", _URL, {}, b"")
_HINT = "Run the app to record."


def test_replay_http_does_not_suggest_a_mode_it_cannot_take() -> None:
    response = replay.replay_http([], hint=_HINT)(_REQUEST)
    assert response.status == 404
    message = json.loads(response.body)["error"]["message"]
    assert message.endswith(f"{_SETUP['replayAdvice']} {_HINT}")
    assert '"auto"' not in message
    assert '"record"' not in message
    assert "cost" not in message


@pytest.mark.parametrize("family", ["stdlib", *FAMILIES, *(f"async-{name}" for name in FAMILIES)])
@pytest.mark.parametrize("row", _SETUP["cases"], ids=lambda row: f"{row['mode']}-{row['file']}")
def test_file_backed_modes(family: str, row: dict[str, Any], tmp_path: Path) -> None:
    path = tmp_path / "nested" / "cassette.json"
    other: CassetteEntry = {
        "request": {"method": "GET", "url": _URL + "other"},
        "responses": [{"status": 200, "body": "kept"}],
    }
    seeded = row["file"] in ("seeded", "longer")
    if seeded:
        seed = ["saved", "stale"] if row["file"] == "longer" else ["saved"]
        write_cassette(
            path,
            [
                {
                    "request": {"method": "GET", "url": _URL},
                    "responses": [{"status": 200, "body": body} for body in seed],
                },
                other,
            ],
        )
    elif row["file"] == "invalid":
        path.parent.mkdir()
        path.write_bytes(b"{")
    before = path.read_bytes() if path.exists() else None
    calls = 0
    closes = 0

    def upstream(_: object) -> HttpResponse:
        nonlocal calls
        calls += 1
        return HttpResponse(200, {"content-type": "application/json"}, b'"upstream"')

    def check_response(status: int, body: bytes, expected: str) -> None:
        if expected == "miss":
            assert status == 404
            message = json.loads(body)["error"]["message"]
            assert message.endswith(f"{_SETUP['fileAdvice']} {_HINT}")
        else:
            assert json.loads(body) == expected

    def check_before_close() -> None:
        assert (path.read_bytes() if path.exists() else None) == before

    def run_stdlib() -> None:
        transport = replay.cassette_transport(
            mode=row["mode"], path=path, inner=upstream, hint=_HINT
        )
        for expected in row["replies"]:
            reply = transport(_REQUEST)
            check_response(reply.status, reply.body, expected)
        check_before_close()
        transport.close()

    def run_native() -> None:
        asynchronous = family.startswith("async-")
        http, adapter = native_backend(family.removeprefix("async-"))
        base = http.MockTransport

        class Inner(base):  # type: ignore[valid-type, misc]  # backend chosen by the matrix
            def close(self) -> None:
                nonlocal closes
                closes += 1

            async def aclose(self) -> None:
                self.close()

        def handler(request: Any) -> Any:
            reply = upstream(request)
            return http.Response(reply.status, headers=reply.headers, content=reply.body)

        async def run_async() -> None:
            transport = adapter.cassette_async_transport(
                mode=row["mode"], path=path, inner=Inner(handler), hint=_HINT
            )
            async with http.AsyncClient(transport=transport) as client:
                for expected in row["replies"]:
                    reply = await client.get(_URL)
                    check_response(reply.status_code, reply.content, expected)
                check_before_close()

        if asynchronous:
            asyncio.run(run_async())
        else:
            transport = adapter.cassette_transport(
                mode=row["mode"], path=path, inner=Inner(handler), hint=_HINT
            )
            with http.Client(transport=transport) as client:
                for expected in row["replies"]:
                    reply = client.get(_URL)
                    check_response(reply.status_code, reply.content, expected)
                check_before_close()

    run = run_stdlib if family == "stdlib" else run_native
    if "error" in row:
        kind = TypeError if row["file"] == "missing" else ValueError
        with pytest.raises(kind, match=row["error"]) as caught:
            run()
        if row["file"] == "missing":
            assert str(caught.value).endswith(f"{_SETUP['fileAdvice']} {_HINT}")
        assert calls == 0
        return
    run()
    assert calls == row["calls"]
    recording = row["mode"] in ("record", "auto")
    assert closes == int(family != "stdlib" and recording)
    if recording:
        saved = read_cassette(path)
        assert saved[1:] == ([other] if seeded else [])
        assert saved[0]["request"] == {"method": "GET", "url": _URL}
        assert saved[0]["responses"] == [{"status": 200, "body": body} for body in row["replies"]]
    else:
        assert (path.read_bytes() if path.exists() else None) == before


@pytest.mark.parametrize("family", ["stdlib", *FAMILIES, *(f"async-{name}" for name in FAMILIES)])
def test_setup_validates_options(family: str, tmp_path: Path) -> None:
    def stdlib_upstream(_: HttpRequest) -> HttpResponse:
        return HttpResponse(200, {}, b"")

    if family == "stdlib":
        setup: Any = replay.cassette_transport
        inner: Any = stdlib_upstream
    else:
        http, adapter = native_backend(family.removeprefix("async-"))
        inner = http.MockTransport(lambda _: http.Response(200))
        setup = (
            adapter.cassette_async_transport
            if family.startswith("async-")
            else adapter.cassette_transport
        )
    path = tmp_path / "unused.json"
    with pytest.raises(TypeError, match="match_header"):
        setup(mode="live", path=path, match_header=("x-tenant",))
    with pytest.raises(TypeError, match="save"):
        setup(mode="live", path=path, inner=inner, save=lambda _: None)
    with pytest.raises(TypeError, match=r"mode.*append"):
        setup(mode="append", path=path)
    with pytest.raises(TypeError, match="path"):
        setup(mode="record", path="", inner=inner)
    with pytest.raises(TypeError, match=r"path.*file"):
        setup(mode="record", path=tmp_path, inner=inner)
    with pytest.raises(TypeError, match=r"path.*file"):
        setup(mode="record", path=f"{path}/", inner=inner)
    with pytest.raises(TypeError, match="inner"):
        setup(mode="live", path=path)
    assert not path.exists()


@pytest.mark.parametrize("suffix", ["/", "/.", "/.."])
def test_refuses_directory_spellings_of_a_cassette(tmp_path: Path, suffix: str) -> None:
    path = tmp_path / "cassette.json"
    write_cassette(path, [])
    with pytest.raises(TypeError, match=r"path.*file"):
        replay.cassette_transport(
            mode="record", path=f"{path}{suffix}", inner=lambda _: HttpResponse(200, {}, b"")
        )
    assert read_cassette(path) == []


def test_live_does_not_check_an_inaccessible_cassette(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "restricted" / "cassette.json"
    stat = Path.stat

    def restricted(target: Path, *, follow_symlinks: bool = True) -> os.stat_result:
        if target == path:
            raise PermissionError("cassette parent is inaccessible")
        return stat(target, follow_symlinks=follow_symlinks)

    monkeypatch.setattr(Path, "stat", restricted)
    transport = replay.cassette_transport(
        mode="live",
        path=path,
        inner=lambda _: HttpResponse(200, {"content-type": "application/json"}, b"42"),
    )
    assert transport(_REQUEST).body == b"42"
    transport.close()


@pytest.mark.parametrize("family", FAMILIES)
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("mode", ["record", "auto"])
def test_native_record_uses_default_upstream(
    family: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mode: str, *, asynchronous: bool
) -> None:
    http, adapter = native_backend(family)
    path = tmp_path / "cassette.json"

    def upstream(*, trust_env: bool) -> Any:
        assert not trust_env
        return http.MockTransport(lambda _: http.Response(200, json=42))

    if asynchronous:
        monkeypatch.setattr(http, "AsyncHTTPTransport", upstream)

        async def run() -> None:
            transport = adapter.cassette_async_transport(mode=mode, path=path)
            async with http.AsyncClient(transport=transport) as client:
                assert (await client.get(_URL)).json() == 42

        asyncio.run(run())
    else:
        monkeypatch.setattr(http, "HTTPTransport", upstream)
        transport = adapter.cassette_transport(mode=mode, path=path)
        with http.Client(transport=transport) as client:
            assert client.get(_URL).json() == 42
    assert read_cassette(path)[0]["responses"] == [{"status": 200, "body": 42}]


def test_stdlib_matching_options(tmp_path: Path) -> None:
    path = tmp_path / "cassette.json"
    match_headers, redact_query = ("x-tenant",), ("token",)
    record = replay.cassette_transport(
        mode="record",
        path=path,
        inner=lambda _: HttpResponse(200, {"content-type": "application/json"}, b'"recorded"'),
        match_headers=match_headers,
        redact_query=redact_query,
    )
    assert record(HttpRequest("GET", f"{_URL}?token=first", {"x-tenant": "a"}, b"")).status == 200
    assert not path.exists()
    record.close()
    assert b"first" not in path.read_bytes()
    transport = replay.cassette_transport(
        mode="replay", path=path, match_headers=match_headers, redact_query=redact_query
    )
    assert (
        transport(HttpRequest("GET", f"{_URL}?token=other", {"x-tenant": "b"}, b"")).status == 404
    )
    assert (
        transport(HttpRequest("GET", f"{_URL}?token=other", {"x-tenant": "a"}, b"")).body
        == b'"recorded"'
    )


@pytest.mark.parametrize("kind", ["cwd", "linked parent", "missing linked parent"])
def test_setup_keeps_original_target(
    kind: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source_root, other_root = tmp_path / "source", tmp_path / "other"
    nested = "nested" if kind == "missing linked parent" else ""
    source = source_root / nested / "cassette.json"
    other = other_root / nested / "cassette.json"
    link = tmp_path / "current"
    source_root.mkdir()
    if not nested:
        write_cassette(source, [])
    write_cassette(other, [])
    if kind == "cwd":
        monkeypatch.chdir(source_root)
        path = Path("cassette.json")
    else:
        try:
            link.symlink_to(source_root, target_is_directory=True)
        except OSError as error:
            pytest.skip(f"directory symlinks are not available: {error}")
        path = link / nested / "cassette.json"
    transport = replay.cassette_transport(
        mode="record",
        path=path,
        inner=lambda _: HttpResponse(200, {"content-type": "application/json"}, b"42"),
    )
    assert transport(_REQUEST).body == b"42"
    if kind == "cwd":
        monkeypatch.chdir(other_root)
    else:
        link.unlink()
        link.symlink_to(other_root, target_is_directory=True)
    transport.close()
    assert read_cassette(source)[0]["responses"] == [{"status": 200, "body": 42}]
    assert read_cassette(other) == []


@pytest.mark.parametrize("family", ["stdlib", *FAMILIES, *(f"async-{name}" for name in FAMILIES)])
@pytest.mark.parametrize("error_type", [OSError, KeyboardInterrupt, asyncio.CancelledError])
def test_file_write_failure_is_terminal(
    family: str, error_type: type[BaseException], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "cassette.json"
    write_cassette(path, [])
    before = path.read_bytes()
    error = error_type("replace interrupted")
    writes = calls = 0

    def replace(*_: object) -> None:
        nonlocal writes
        writes += 1
        raise error

    def upstream(_: object) -> HttpResponse:
        nonlocal calls
        calls += 1
        return HttpResponse(200, {"content-type": "application/json"}, b"42")

    monkeypatch.setattr(os, "replace", replace)
    first = InfrastructureError if error_type is OSError else error_type
    if family == "stdlib":
        transport = replay.cassette_transport(mode="record", path=path, inner=upstream)
        assert transport(_REQUEST).body == b"42"
        with pytest.raises(first, match="replace interrupted"):
            transport.close()
        with pytest.raises(InfrastructureError, match="replace interrupted"):
            transport(_REQUEST)
        with pytest.raises(InfrastructureError, match="replace interrupted"):
            transport.close()
    else:
        http, adapter = native_backend(family.removeprefix("async-"))

        def handler(request: Any) -> Any:
            reply = upstream(request)
            return http.Response(reply.status, headers=reply.headers, content=reply.body)

        async def run() -> None:
            native = adapter.cassette_async_transport(
                mode="record", path=path, inner=http.MockTransport(handler)
            )
            request = http.Request("GET", _URL)
            assert (await native.handle_async_request(request)).json() == 42
            with pytest.raises(first, match="replace interrupted"):
                await native.aclose()
            with pytest.raises(InfrastructureError, match="replace interrupted"):
                await native.handle_async_request(request)
            with pytest.raises(InfrastructureError, match="replace interrupted"):
                await native.aclose()

        if family.startswith("async-"):
            asyncio.run(run())
        else:
            native = adapter.cassette_transport(
                mode="record", path=path, inner=http.MockTransport(handler)
            )
            request = http.Request("GET", _URL)
            assert native.handle_request(request).json() == 42
            with pytest.raises(first, match="replace interrupted"):
                native.close()
            with pytest.raises(InfrastructureError, match="replace interrupted"):
                native.handle_request(request)
            with pytest.raises(InfrastructureError, match="replace interrupted"):
                native.close()
    assert calls == writes == 1
    assert path.read_bytes() == before
    assert list(tmp_path.iterdir()) == [path]


@pytest.mark.parametrize("family", FAMILIES)
def test_closed_transport_cannot_enter_a_second_client_context(family: str, tmp_path: Path) -> None:
    http, adapter = native_backend(family)
    base = http.MockTransport
    entered = 0

    class Inner(base):  # type: ignore[valid-type, misc]  # backend chosen by the matrix
        def __enter__(self) -> Any:
            nonlocal entered
            entered += 1
            return self

    record = adapter.cassette_transport(
        mode="record", path=tmp_path / "cassette.json", inner=Inner(lambda _: http.Response(200))
    )
    with http.Client(transport=record):
        pass
    with pytest.raises(TypeError, match="clos"), http.Client(transport=record):
        pytest.fail("closed recorder entered the upstream again")
    assert entered == 1


@pytest.mark.parametrize("family", FAMILIES)
def test_repeated_async_close_does_not_need_an_event_loop(family: str, tmp_path: Path) -> None:
    http, adapter = native_backend(family)
    record = adapter.cassette_async_transport(
        mode="record",
        path=tmp_path / "cassette.json",
        inner=http.MockTransport(lambda _: http.Response(200)),
    )
    asyncio.run(record.aclose())
    # Complete an already-closed transport without installing a particular async runtime.
    with pytest.raises(StopIteration):
        record.aclose().send(None)
    with pytest.raises(TypeError, match="clos"):
        record.__aenter__().send(None)


@pytest.mark.parametrize("family", FAMILIES)
def test_native_overlapping_close_is_refused(family: str, tmp_path: Path) -> None:
    http, adapter = native_backend(family)
    path = tmp_path / "cassette.json"
    base = http.AsyncBaseTransport

    async def run() -> None:
        started, release, follower_started = asyncio.Event(), asyncio.Event(), asyncio.Event()
        closes = calls = 0

        class Inner(base):  # type: ignore[valid-type, misc]  # backend chosen by the matrix
            async def handle_async_request(self, request: Any) -> Any:
                nonlocal calls
                calls += 1
                return http.Response(200, json=42)

            async def aclose(self) -> None:
                nonlocal closes
                closes += 1
                if closes == 1:
                    started.set()
                    await release.wait()
                    # The zero deadline fires only if reentrant close waits.
                    with pytest.raises(TypeError, match="already closing"):
                        async with asyncio.timeout(0):
                            await record.aclose()
                    raise OSError("first shutdown failed")

        record = adapter.cassette_async_transport(mode="record", path=path, inner=Inner())
        request = http.Request("GET", _URL)
        assert (await record.handle_async_request(request)).json() == 42

        async def follow() -> None:
            follower_started.set()
            await record.aclose()

        leader = asyncio.create_task(record.aclose())
        await started.wait()
        follower = asyncio.create_task(follow())
        await follower_started.wait()
        result: object
        try:
            assert not path.exists()
            assert follower.done()
            with pytest.raises(TypeError, match="already closing"):
                await follower
            with pytest.raises(TypeError, match="clos"):
                await record.handle_async_request(request)
        finally:
            release.set()
            result, _ = await asyncio.gather(leader, follower, return_exceptions=True)
        assert isinstance(result, InfrastructureError)
        assert "first shutdown failed" in str(result)
        with pytest.raises(InfrastructureError, match="first shutdown failed") as repeated:
            await record.aclose()
        assert str(repeated.value) == str(result)
        assert closes == calls == 1
        assert not path.exists()

    asyncio.run(run())


@pytest.mark.parametrize("family", ["stdlib", *FAMILIES])
def test_sync_overlapping_close_fails_before_replacement(
    family: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "cassette.json"
    replacing, release = Event(), Event()
    real_replace = os.replace
    writes = 0

    def hold_replace(source: Path, target: Path) -> None:
        nonlocal writes
        writes += 1
        replacing.set()
        assert release.wait(5)
        real_replace(source, target)

    if family == "stdlib":
        record = replay.cassette_transport(
            mode="record", path=path, inner=lambda _: HttpResponse(200, {}, b"")
        )
        close = record.close
    else:
        http, adapter = native_backend(family)
        native = adapter.cassette_transport(
            mode="record", path=path, inner=http.MockTransport(lambda _: http.Response(200))
        )
        close = native.close

    monkeypatch.setattr(os, "replace", hold_replace)
    with ThreadPoolExecutor(max_workers=1) as pool:
        leader = pool.submit(close)
        try:
            assert replacing.wait(5)
            with pytest.raises(TypeError, match="already closing"):
                close()
            assert not leader.done()
            assert not path.exists()
        finally:
            release.set()
        leader.result(timeout=5)
    close()
    assert writes == 1
    assert read_cassette(path) == []


@pytest.mark.parametrize("family", FAMILIES)
def test_overlapping_context_exit_preserves_cancellation(family: str, tmp_path: Path) -> None:
    http, adapter = native_backend(family)
    base = http.AsyncBaseTransport

    async def run() -> None:
        entered, closing, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
        interruption: asyncio.CancelledError | None = None

        class Inner(base):  # type: ignore[valid-type, misc]  # backend chosen by the matrix
            async def aclose(self) -> None:
                closing.set()
                await release.wait()

        record = adapter.cassette_async_transport(
            mode="record", path=tmp_path / "cassette.json", inner=Inner()
        )

        async def use_client() -> None:
            nonlocal interruption
            async with http.AsyncClient(transport=record):
                entered.set()
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError as error:
                    interruption = error
                    raise

        client = asyncio.create_task(use_client())
        await entered.wait()
        leader = asyncio.create_task(record.aclose())
        await closing.wait()
        try:
            client.cancel("stop the client")
            with pytest.raises(asyncio.CancelledError, match="stop the client") as caught:
                await client
            assert caught.value is interruption
            assert client.cancelled()
        finally:
            release.set()
            await leader

    asyncio.run(run())


@pytest.mark.parametrize("family", FAMILIES)
def test_context_exit_keeps_body_exception_when_shutdown_fails(family: str, tmp_path: Path) -> None:
    http, adapter = native_backend(family)
    base = http.BaseTransport
    original = ValueError("client body failed")
    path = tmp_path / "cassette.json"

    class Inner(base):  # type: ignore[valid-type, misc]  # backend chosen by the matrix
        def __exit__(self, *_: object) -> None:
            raise OSError("shutdown failed")

    record = adapter.cassette_transport(mode="record", path=path, inner=Inner())
    with (
        pytest.raises(ValueError, match="client body failed") as caught,
        http.Client(transport=record),
    ):
        raise original
    assert caught.value is original
    assert any("shutdown failed" in note for note in original.__notes__)
    assert not path.exists()
