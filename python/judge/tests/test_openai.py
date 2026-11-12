"""Exercise the real urllib transport against local HTTP servers only."""

from __future__ import annotations

import asyncio
import json
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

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
    assert reply.usage == {
        "input_tokens": 12,
        "output_tokens": 5,
        "cached_input_tokens": 3,
        "reasoning_tokens": 2,
        "cost": 0.01,
    }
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
