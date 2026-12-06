"""The README example of a gateway behind a proxy, run against a local proxy.

The test reads the code block of `python/judge/README.md` and runs it with the two hosts changed to
local ones, so the text that readers copy is the text that runs. A local server cannot end the TLS
tunnel that `urllib` opens for `https://`, so the gateway URL is `http://` here.
"""

from __future__ import annotations

import asyncio
import re
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any

import pytest

from python.judge.tests.support import answering, server
from trialkit.core import InfrastructureError, ModelRequest

README = Path(__file__).resolve().parents[1] / "README.md"
CHAT_REPLY = {"model": "m", "choices": [{"finish_reason": "stop", "message": {"content": "ok"}}]}


@pytest.fixture(autouse=True)
def hostile_proxy_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    """The environment says: no proxy for any host, and a dead proxy for the rest.

    The example must send its requests to the proxy that its code names, whatever the environment.
    """
    for name in ("NO_PROXY", "no_proxy"):
        monkeypatch.setenv(name, "*")
    for name in ("HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY"):
        monkeypatch.setenv(name, "http://127.0.0.1:9")


def example_namespace(proxy_url: str, *, scheme: str = "http") -> dict[str, Any]:
    """Runs the code block of the section on gateways, with the local proxy as its proxy."""
    section = README.read_text(encoding="utf-8").split("### Gateway, auth headers and proxy")[1]
    code = re.search(r"```python\n(.*?)```", section, re.DOTALL)
    assert code is not None
    text = code.group(1).replace("https://llm-gateway", f"{scheme}://llm-gateway")
    text = text.replace("proxy.example.com:3128", proxy_url.removeprefix("http://"))
    namespace: dict[str, Any] = {}
    exec(compile(text, str(README), "exec"), namespace)
    return namespace


def generate(namespace: dict[str, Any]) -> str:
    ports = namespace["gateway_provider"]("sk-test-key", "team-secret")
    reply = asyncio.run(ports["model"].generate(ModelRequest(messages=[])))
    text: str = reply.text
    return text


def test_the_request_goes_to_the_proxy_with_the_gateway_url_and_headers() -> None:
    handler, seen = answering(200, CHAT_REPLY)
    with server(handler) as proxy:
        text = generate(example_namespace(proxy))

    assert text == "ok"
    [request] = seen
    assert request.path == "http://llm-gateway.example.com/openai/v1/chat/completions"
    assert request.headers["Authorization"] == "Bearer sk-test-key"
    assert request.headers["X-Team-Token"] == "team-secret"
    assert request.body["model"] == "gpt-4.1-mini"


def test_a_redirect_is_reported_and_not_followed() -> None:
    requested: list[str] = []

    class Redirecting(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            requested.append(self.path)
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(302)
            self.send_header("Location", "http://elsewhere.example.invalid/v1/chat/completions")
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *args: Any) -> None:
            pass

    with server(Redirecting) as proxy, pytest.raises(InfrastructureError, match="HTTP 302"):
        generate(example_namespace(proxy))

    assert requested == ["http://llm-gateway.example.com/openai/v1/chat/completions"]


def test_an_error_status_comes_back_as_a_response_that_the_client_reports() -> None:
    handler, seen = answering(401, {"error": {"type": "auth", "message": "bad token"}})
    with server(handler) as proxy, pytest.raises(InfrastructureError, match="HTTP 401 auth: bad"):
        generate(example_namespace(proxy))

    assert len(seen) == 1  # 401 is no retry status


def test_an_https_gateway_opens_a_connect_tunnel_through_the_proxy() -> None:
    tunnels: list[str] = []

    class Tunnel(BaseHTTPRequestHandler):
        def do_CONNECT(self) -> None:
            tunnels.append(self.path)
            self.send_response(200, "Connection established")
            self.end_headers()
            self.close_connection = True  # no TLS here: the client fails its handshake

        def log_message(self, *args: Any) -> None:
            pass

    with server(Tunnel) as proxy, pytest.raises(InfrastructureError):
        generate(example_namespace(proxy, scheme="https"))

    assert set(tunnels) == {"llm-gateway.example.com:443"}  # the client retries a failed connection
