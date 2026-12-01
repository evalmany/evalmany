"""Exercise the real urllib transport against local HTTP servers only."""

from __future__ import annotations

import asyncio
import io
import json
import threading
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import replace
from email.message import Message
from functools import partial
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any

import pytest

from python.judge.tests.support import answering, score_judge, server
from trialkit.core import InfrastructureError, TokenUsage
from trialkit.judge import (
    JsonSchema,
    ModelClient,
    ModelMessage,
    ModelRequest,
    anthropic_model,
    openai_model,
)

# Both OpenAI APIs and Anthropic send their requests through one transport.
MAKERS: list[Callable[..., ModelClient]] = [
    openai_model,
    partial(openai_model, api="responses"),
    anthropic_model,
]


@pytest.mark.parametrize(
    "row",
    [
        row
        for row in json.loads(
            (Path(__file__).resolve().parents[3] / "spec/fixtures/judge-options.json").read_text(
                encoding="utf-8"
            )
        )["defaultText"]
        if "hashText" in row
    ],
    ids=lambda row: row["id"],
)
def test_lone_surrogate_evidence_reaches_the_http_server(row: dict[str, Any]) -> None:
    from trialkit.core.util import sha256_hex
    from trialkit.judge import rubric_judge, rubric_v1

    answer = {
        "model": "m",
        "choices": [
            {"message": {"content": '{"reason":"r","pass":true}'}, "finish_reason": "stop"}
        ],
    }
    handler, seen = answering(200, answer)
    with server(handler) as host:
        model = openai_model(base_url=host, api_key="fake", model="m")
        judge = rubric_judge(
            model=model, rubric="r", template=replace(rubric_v1, system="{{input}}")
        )
        result = score_judge(judge, input=row["value"], output=row["value"])
    assert result.passed
    assert seen[0].body["messages"][0]["content"] == row["value"]
    assert row["value"] in seen[0].body["messages"][1]["content"]
    assert result.data["judge"]["promptHash"] == "sha256:" + sha256_hex(row["hashText"])


def test_chat_request_and_usage() -> None:
    seen: list[tuple[str, str | None, dict[str, Any]]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append((self.path, self.headers.get("Authorization"), body))
            response = json.dumps(
                {
                    "model": "snapshot",
                    "choices": [
                        {
                            "message": {"content": '{"reason":"ok","pass":true}'},
                            "finish_reason": "stop",
                        }
                    ],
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


@pytest.mark.parametrize("make", MAKERS, ids=["chat", "responses", "anthropic"])
@pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
def test_post_redirect_never_sends_key_to_target(
    status: int, make: Callable[..., ModelClient]
) -> None:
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
            model = make(base_url=source, api_key="fake-token", model="test")
            with pytest.raises(InfrastructureError) as caught:
                asyncio.run(model.generate(ModelRequest(messages=[])))
            cause = caught.value.__cause__
            assert isinstance(cause, urllib.error.HTTPError)
            assert cause.code == status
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
        with pytest.raises(InfrastructureError, match="localhost:m: no reply in 1000 ms") as caught:
            asyncio.run(model.generate(ModelRequest(messages=[])))
        assert isinstance(caught.value.__cause__, TimeoutError)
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

    monkeypatch.setattr("trialkit.judge._http.asyncio.sleep", sleep)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            seen.append(status)
            code = 200 if recovers and len(seen) > 1 else status
            body = json.dumps(
                {
                    "model": "m",
                    "choices": [
                        {
                            "message": {"content": '{"reason":"r","pass":false}'},
                            "finish_reason": "stop",
                        }
                    ],
                }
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
            with pytest.raises(InfrastructureError) as caught:
                asyncio.run(model.generate(ModelRequest(messages=[])))
            cause = caught.value.__cause__
            assert isinstance(cause, urllib.error.HTTPError)
            assert cause.code == status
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
    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(model.generate(ModelRequest(messages=[])))
    assert isinstance(caught.value.__cause__, urllib.error.HTTPError)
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

        monkeypatch.setattr("trialkit.judge._http.asyncio.sleep", sleep)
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
            return io.BytesIO(
                b'{"model":"m","choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}'
            )

    async def sleep(delay: float) -> None:
        delays.append(delay)

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Recovering())
    monkeypatch.setattr("trialkit.judge._http.asyncio.sleep", sleep)
    model = openai_model(base_url="http://localhost", api_key="fake", model="m")
    reply = asyncio.run(model.generate(ModelRequest(messages=[])))
    assert reply.text == "ok"
    assert len(calls) == 3
    assert len(delays) == 2
    assert 0.375 <= delays[0] <= 0.5
    assert 0.75 <= delays[1] <= 1


def test_exhausted_connection_errors_name_the_client(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[Any] = []
    failure = ConnectionRefusedError("refused")

    class Down:
        def open(self, request: Any, timeout: float) -> Any:
            calls.append(request)
            raise failure

    async def sleep(_delay: float) -> None:
        return None

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Down())
    monkeypatch.setattr("trialkit.judge._http.asyncio.sleep", sleep)
    model = openai_model(base_url="http://localhost", api_key="fake", model="m")
    with pytest.raises(InfrastructureError, match="localhost:m: refused") as caught:
        asyncio.run(model.generate(ModelRequest(messages=[])))
    assert caught.value.__cause__ is failure
    assert len(calls) == 3


def test_deadline_keeps_the_last_connection_error(monkeypatch: pytest.MonkeyPatch) -> None:
    failure = ConnectionRefusedError("refused")

    class Down:
        def open(self, request: Any, timeout: float) -> Any:
            raise failure

    async def sleep(_delay: float) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Down())
    monkeypatch.setattr("trialkit.judge._http.asyncio.sleep", sleep)
    # This test exercises the real request deadline, not a bound on machine speed.
    model = openai_model(
        base_url="http://localhost", api_key="fake", model="m", request_timeout_ms=100
    )
    with pytest.raises(InfrastructureError, match="localhost:m: no reply in 100 ms") as caught:
        asyncio.run(model.generate(ModelRequest(messages=[])))
    assert caught.value.__cause__ is failure


@pytest.mark.parametrize("body", [b"not JSON", b"{}"])
def test_malformed_success_replies_do_not_retry(
    body: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:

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

    from trialkit.judge._http import _retry_delay, _retryable

    monkeypatch.setattr("trialkit.judge._http.time.time", lambda: 1000)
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


RESPONSES_ANSWER = {
    "model": "gpt-test",
    "status": "completed",
    "output": [{"type": "message", "content": [{"type": "output_text", "text": "ok"}]}],
}


def test_responses_request_never_stores_and_maps_messages_and_settings() -> None:
    handler, seen = answering(200, RESPONSES_ANSWER)
    messages = [
        ModelMessage("system", "Grade."),
        ModelMessage("user", "Hello."),
        ModelMessage("assistant", "Hi."),
    ]
    schema: JsonSchema = {"name": "verdict", "schema": {"type": "object"}}
    with server(handler) as host:
        model = openai_model(
            base_url=host + "/v1", api_key="fake-token", model="gpt-test", api="responses"
        )
        request = ModelRequest(
            messages=messages, json_schema=schema, max_output_tokens=40, temperature=0
        )
        reply = asyncio.run(model.generate(request))
        asyncio.run(model.generate(ModelRequest(messages=[])))
    assert [request.path for request in seen] == ["/v1/responses", "/v1/responses"]
    assert seen[0].headers["Authorization"] == "Bearer fake-token"
    assert seen[0].body == {
        "model": "gpt-test",
        "input": [
            {"role": "system", "content": "Grade."},
            {"role": "user", "content": "Hello."},
            {"role": "assistant", "content": "Hi."},
        ],
        "store": False,
        "max_output_tokens": 40,
        "temperature": 0,
        "text": {
            "format": {
                "type": "json_schema",
                "name": "verdict",
                "schema": {"type": "object"},
                "strict": True,
            }
        },
    }
    # A request without settings still asks the server not to store the response.
    assert seen[1].body == {"model": "gpt-test", "input": [], "store": False}
    assert (reply.text, reply.model) == ("ok", "gpt-test")
    assert "fake-token" not in repr(model)


def test_responses_uses_the_id_of_chat_completions() -> None:
    options: dict[str, Any] = {"base_url": "https://openrouter.ai/api/v1", "api_key": "k"}
    assert openai_model(**options, model="m", api="responses").id == "openrouter:m"
    assert openai_model(**options, model="m", api="responses", id="mine").id == "mine"


@pytest.mark.parametrize(
    ("options", "message"),
    [
        ({"api": "other"}, 'api must be "chat" or "responses", got "other"'),
        (
            {"max_output_tokens_param": "other"},
            'max_output_tokens_param must be "max_tokens" or "max_completion_tokens", got "other"',
        ),
        (
            {"api": "responses", "max_output_tokens_param": "max_tokens"},
            'max_output_tokens_param is not supported with api "responses", got "max_tokens"',
        ),
    ],
)
def test_api_and_token_limit_options_are_checked_together(
    options: dict[str, Any], message: str
) -> None:
    with pytest.raises(ValueError, match=f"openai_model: {message}"):
        openai_model(**{"base_url": "http://localhost", "api_key": "k", "model": "m", **options})


@pytest.mark.parametrize("custom", [False, True])
def test_retry_attempt_gets_only_the_remaining_deadline(
    custom: bool,  # noqa: FBT001 - pytest parameter
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from types import SimpleNamespace

    from trialkit.judge.http import HttpRequest, HttpResponse

    clock = [10.0]
    timeouts: list[float] = []
    body = b'{"model":"m","choices":[{"message":{"content":"ok"},"finish_reason":"stop"}]}'

    def attempt(timeout: float) -> None:
        timeouts.append(timeout)
        if len(timeouts) == 1:
            raise ConnectionResetError("retry")

    class Reply:
        def open(self, _request: Any, timeout: float) -> io.BytesIO:
            attempt(timeout)
            return io.BytesIO(body)

    def send(request: HttpRequest) -> HttpResponse:
        attempt(request.timeout)
        return HttpResponse(200, {}, body)

    async def sleep(_delay: float) -> None:
        clock[0] += 0.75

    monkeypatch.setattr("trialkit.judge._http.time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr("trialkit.judge._http.asyncio.sleep", sleep)
    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Reply())
    model = openai_model(
        base_url="http://localhost",
        api_key="fake",
        model="m",
        request_timeout_ms=1000,
        transport=send if custom else None,
    )
    assert asyncio.run(model.generate(ModelRequest(messages=[]))).text == "ok"
    assert timeouts == [1.0, 0.25]
