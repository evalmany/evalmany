"""Exercise the real urllib transport against local HTTP servers only."""

from __future__ import annotations

import asyncio
import io
import json
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from trialkit.core import TokenUsage
from trialkit.judge import ModelMessage, ModelRequest, openai_model


@contextmanager
def server(handler: type[BaseHTTPRequestHandler]) -> Iterator[str]:
    http = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    # `shutdown()` waits for one poll of the server: 0.5 s by default, and 8 tests start servers.
    thread = threading.Thread(
        target=http.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
    )
    thread.start()
    try:
        yield f"http://127.0.0.1:{http.server_port}"
    finally:
        http.shutdown()
        http.server_close()
        thread.join()


def test_chat_request_and_usage() -> None:
    seen: list[tuple[str, str | None, dict[str, Any]]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append((self.path, self.headers.get("Authorization"), body))
            response = json.dumps(
                {
                    "model": "snapshot",
                    "choices": [{"message": {"content": '{"reason":"ok","pass":true}'}}],
                    "usage": {
                        "prompt_tokens": 12,
                        "completion_tokens": 5,
                        "prompt_tokens_details": {"cached_tokens": 3},
                        "completion_tokens_details": {"reasoning_tokens": 2},
                        "cost": 0.01,
                    },
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

        def log_message(self, *args: Any) -> None:
            pass

    with server(Handler) as host:
        model = openai_model(base_url=host + "/v1", api_key="fake-token", model="gpt-test")
        request = ModelRequest(
            messages=[ModelMessage("user", "hello")],
            json_schema={"name": "rubric", "schema": {"type": "object"}},
            max_output_tokens=42,
        )
        reply = asyncio.run(model.generate(request))
        legacy = openai_model(
            base_url=host + "/v1",
            api_key="fake-token",
            model="gpt-test",
            max_output_tokens_param="max_tokens",
        )
        asyncio.run(legacy.generate(ModelRequest(messages=[], temperature=0, max_output_tokens=4)))
    assert seen[0] == (
        "/v1/chat/completions",
        "Bearer fake-token",
        {
            "model": "gpt-test",
            "messages": [{"role": "user", "content": "hello"}],
            "max_completion_tokens": 42,
            "response_format": {
                "type": "json_schema",
                "json_schema": {"name": "rubric", "schema": {"type": "object"}, "strict": True},
            },
        },
    )
    assert seen[1][2] == {"model": "gpt-test", "messages": [], "temperature": 0, "max_tokens": 4}
    assert reply.model == "snapshot"
    assert reply.json == {"reason": "ok", "pass": True}
    assert reply.usage == TokenUsage(
        input_tokens=12,
        output_tokens=5,
        cached_input_tokens=3,
        reasoning_tokens=2,
        cost=0.01,
    )
    assert "fake-token" not in repr(model)


@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
def test_post_redirect_never_sends_key_to_target(status: int) -> None:
    received: list[str] = []

    class Target(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            received.append(self.headers.get("Authorization", ""))
            self.send_response(200)
            self.end_headers()

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            self.do_GET()

        def log_message(self, *args: Any) -> None:
            pass

    with server(Target) as target:

        class Redirect(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                # Drain the POST before closing; unread bytes can cause a TCP reset on Windows.
                self.rfile.read(int(self.headers["Content-Length"]))
                self.send_response(status)
                self.send_header("Location", target + "/stolen")
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, *args: Any) -> None:
                pass

        with server(Redirect) as source:
            model = openai_model(base_url=source, api_key="fake-token", model="test")
            with pytest.raises(urllib.error.HTTPError) as caught:
                asyncio.run(model.generate(ModelRequest(messages=[])))
            assert caught.value.code == status
    assert received == []


def test_host_ids_and_invalid_timeouts() -> None:
    for host, provider in [
        ("api.openai.com", "openai"),
        ("openrouter.ai", "openrouter"),
        ("x.azuredatabricks.net", "databricks"),
        ("x.databricks.com", "databricks"),
        ("custom.example", "custom"),
    ]:
        assert (
            openai_model(base_url=f"https://{host}/v1", api_key="fake", model="m").id
            == f"{provider}:m"
        )
    for value in (0, -1, float("nan"), float("inf")):
        with pytest.raises(ValueError, match="request_timeout_ms"):
            openai_model(
                base_url="http://localhost", api_key="fake", model="m", request_timeout_ms=value
            )


def test_request_deadline_bounds_a_blocked_transport(monkeypatch: pytest.MonkeyPatch) -> None:
    # This test exercises the request timer; the fake transport is released in the finally block.
    entered = threading.Event()
    release = threading.Event()

    class Blocked:
        def open(self, request: Any, timeout: float) -> Any:
            entered.set()
            release.wait()
            raise OSError("released")

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Blocked())
    model = openai_model(
        base_url="http://localhost", api_key="fake", model="m", request_timeout_ms=1000
    )
    try:
        with pytest.raises(TimeoutError):
            asyncio.run(model.generate(ModelRequest(messages=[])))
        assert entered.is_set()
    finally:
        release.set()


@pytest.mark.parametrize("status", [408, 409, 429, 500, 503])
@pytest.mark.parametrize("recovers", [True, False])
def test_transient_http_retries_match_sdk_default(
    status: int, monkeypatch: pytest.MonkeyPatch, *, recovers: bool
) -> None:
    seen: list[int] = []
    delays: list[float] = []

    async def sleep(delay: float) -> None:
        delays.append(delay)

    monkeypatch.setattr("trialkit.judge._model.asyncio.sleep", sleep)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            seen.append(status)
            code = 200 if recovers and len(seen) > 1 else status
            body = json.dumps(
                {"model": "m", "choices": [{"message": {"content": '{"reason":"r","pass":false}'}}]}
            ).encode()
            self.send_response(code)
            self.send_header("Retry-After", "0.25")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: Any) -> None:
            pass

    with server(Handler) as host:
        model = openai_model(base_url=host, api_key="fake", model="m")
        if recovers:
            reply = asyncio.run(model.generate(ModelRequest(messages=[])))
            assert json.loads(reply.text)["pass"] is False
            assert len(seen) == 2
            assert delays == [0.25]
        else:
            with pytest.raises(urllib.error.HTTPError) as caught:
                asyncio.run(model.generate(ModelRequest(messages=[])))
            assert caught.value.code == status
            assert len(seen) == 3
            assert delays == [0.25, 0.25]


@pytest.mark.parametrize("status", [400, 401, 403, 404, 422])
def test_permanent_http_errors_do_not_retry(status: int, monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[Any] = []

    class Down:
        def open(self, request: Any, timeout: float) -> Any:
            calls.append(request)
            raise urllib.error.HTTPError(request.full_url, status, "permanent", Message(), None)

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Down())
    model = openai_model(base_url="http://localhost", api_key="fake", model="m")
    with pytest.raises(urllib.error.HTTPError):
        asyncio.run(model.generate(ModelRequest(messages=[])))
    assert len(calls) == 1


def test_connection_errors_retry_and_cancellation_stops_backoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[Any] = []

    class Down:
        def open(self, request: Any, timeout: float) -> Any:
            calls.append(request)
            raise ConnectionResetError("connection reset")

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Down())

    async def run() -> None:
        sleeping = asyncio.Event()
        stopped = asyncio.Event()

        async def sleep(_delay: float) -> None:
            sleeping.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()

        monkeypatch.setattr("trialkit.judge._model.asyncio.sleep", sleep)
        model = openai_model(base_url="http://localhost", api_key="fake", model="m")
        task = asyncio.create_task(model.generate(ModelRequest(messages=[])))
        await sleeping.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert stopped.is_set()
        assert len(calls) == 1

    asyncio.run(run())


def test_connection_resets_retry_twice_with_bounded_backoff(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[Any] = []
    delays: list[float] = []

    class Recovering:
        def open(self, request: Any, timeout: float) -> io.BytesIO:
            calls.append(request)
            if len(calls) <= 2:
                raise ConnectionResetError("connection reset")
            return io.BytesIO(b'{"model":"m","choices":[{"message":{"content":"ok"}}]}')

    async def sleep(delay: float) -> None:
        delays.append(delay)

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Recovering())
    monkeypatch.setattr("trialkit.judge._model.asyncio.sleep", sleep)
    model = openai_model(base_url="http://localhost", api_key="fake", model="m")
    reply = asyncio.run(model.generate(ModelRequest(messages=[])))
    assert reply.text == "ok"
    assert len(calls) == 3
    assert len(delays) == 2
    assert 0.375 <= delays[0] <= 0.5
    assert 0.75 <= delays[1] <= 1


@pytest.mark.parametrize("body", [b"not JSON", b"{}"])
def test_malformed_success_replies_do_not_retry(
    body: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:
    from trialkit.core import InfrastructureError

    calls: list[Any] = []

    class Unreadable:
        def open(self, request: Any, timeout: float) -> io.BytesIO:
            calls.append(request)
            return io.BytesIO(body)

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Unreadable())
    model = openai_model(base_url="http://localhost", api_key="fake", model="m")
    with pytest.raises(InfrastructureError):
        asyncio.run(model.generate(ModelRequest(messages=[])))
    assert len(calls) == 1


def test_retry_headers_and_server_retry_hint(monkeypatch: pytest.MonkeyPatch) -> None:
    from email.utils import formatdate

    from trialkit.judge._model import _retry_delay, _retryable

    monkeypatch.setattr("trialkit.judge._model.time.time", lambda: 1000)
    for headers, expected in [
        ({"retry-after-ms": "250", "Retry-After": "2"}, 0.25),
        ({"retry-after-ms": "invalid", "Retry-After": "0.5"}, 0.5),
        ({"Retry-After": formatdate(1002, usegmt=True)}, 2),
    ]:
        fields = Message()
        for key, value in headers.items():
            fields[key] = value
        error = urllib.error.HTTPError("http://localhost", 429, "retry", fields, None)
        assert _retry_delay(error, 0) == expected
    fields = Message()
    fields["Retry-After"] = "100000"
    error = urllib.error.HTTPError("http://localhost", 503, "retry", fields, None)
    assert 0.375 <= _retry_delay(error, 0) <= 0.5
    fields["x-should-retry"] = "false"
    assert not _retryable(error)
