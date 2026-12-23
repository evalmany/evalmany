"""The reason of an HTTP error: `<id>: HTTP <status> <type>: <message>`, from the reply body."""

from __future__ import annotations

import asyncio
import http.client
import io
import threading
import urllib.error
import urllib.request
from email.message import Message
from http.server import BaseHTTPRequestHandler
from typing import Any

import pytest

from python.judge.tests.support import answering, server
from trialkit.core import (
    Dataset,
    DecisionRequest,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    run_eval,
)
from trialkit.judge import (
    ModelClient,
    ModelRequest,
    anthropic_model,
    openai_decisions,
    openai_model,
    rubric_judge,
)
from trialkit.judge.http import HttpTransport, urllib_transport

KIB = 1024


class Stream(io.BytesIO):
    """The body of an error reply. It counts the bytes that the client read."""

    def __init__(self, body: bytes) -> None:
        super().__init__(body)
        self.bytes_read = 0

    def read(self, size: int | None = -1) -> bytes:
        data = super().read(size)
        self.bytes_read += len(data)
        return data


def _reject(monkeypatch: pytest.MonkeyPatch, body: bytes, status: int = 400) -> list[Stream]:
    """Makes every request fail with an HTTP error that has this body. Returns the bodies."""
    streams: list[Stream] = []

    class Rejecting:
        def open(self, request: Any, timeout: float) -> Any:
            streams.append(Stream(body))
            reason = http.client.responses[status]
            raise urllib.error.HTTPError(request.full_url, status, reason, Message(), streams[-1])

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Rejecting())
    return streams


def _failure(model: ModelClient) -> InfrastructureError:
    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(model.generate(ModelRequest(messages=[])))
    return caught.value


def _clients() -> list[ModelClient]:
    options: dict[str, Any] = {"base_url": "http://localhost", "api_key": "fake", "model": "m"}
    return [
        openai_model(**options, id="fake:m"),
        openai_model(**options, id="fake:m", api="responses"),
        anthropic_model(**options, id="fake:m"),
    ]


@pytest.mark.parametrize(
    ("body", "message"),
    [
        (
            b'{"error":{"type":"invalid_request_error","message":"Unknown model"}}',
            "fake:m: HTTP 400 invalid_request_error: Unknown model",
        ),
        # Without a type, the reason phrase of the status stands in.
        (b'{"error":{"message":"Unknown model"}}', "fake:m: HTTP 400 Bad Request: Unknown model"),
        (b'{"error":{"type":"invalid_request_error"}}', "fake:m: HTTP 400 invalid_request_error"),
        (b"<html>The proxy failed.</html>", "fake:m: HTTP 400 Bad Request"),
        (b"", "fake:m: HTTP 400 Bad Request"),
        (b'{"error":"Unknown model"}', "fake:m: HTTP 400 Bad Request"),
        (b'{"error":{"type":7,"message":["Unknown model"]}}', "fake:m: HTTP 400 Bad Request"),
        (b'{"error":{"type":"","message":""}}', "fake:m: HTTP 400 Bad Request"),
        (b"[1]", "fake:m: HTTP 400 Bad Request"),
    ],
)
def test_the_message_has_the_status_the_type_and_the_message_of_the_provider(
    body: bytes, message: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    streams = _reject(monkeypatch, body)
    for model in _clients():
        error = _failure(model)
        assert str(error) == message
        assert isinstance(error.__cause__, urllib.error.HTTPError)
        assert error.__cause__.code == 400
    assert all(stream.closed for stream in streams)


def test_a_complete_64_kib_body_keeps_provider_details(monkeypatch: pytest.MonkeyPatch) -> None:
    detail = b'{"error":{"type":"overloaded_error","message":"Overloaded"}}'
    streams = _reject(monkeypatch, detail + b" " * (64 * KIB - len(detail)))
    clients = _clients()
    clients.append(
        openai_model(
            base_url="http://localhost",
            api_key="fake",
            model="m",
            id="fake:m",
            transport=urllib_transport,
        )
    )
    for model in clients:
        assert str(_failure(model)) == "fake:m: HTTP 400 overloaded_error: Overloaded"
    assert [stream.bytes_read for stream in streams] == [64 * KIB] * len(clients)


def test_an_oversized_body_discards_its_parseable_prefix(monkeypatch: pytest.MonkeyPatch) -> None:
    detail = b'{"error":{"type":"overloaded_error","message":"Overloaded"}}'
    streams = _reject(monkeypatch, detail + b" " * (10 * KIB * KIB))
    error = _failure(_clients()[2])
    # A parseable prefix is not a complete body within the limit.
    assert str(error) == "fake:m: HTTP 400 Bad Request"
    assert [stream.bytes_read for stream in streams] == [64 * KIB + 1]


def test_an_oversized_message_body_reads_only_64_kib_plus_one_byte(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    message = b"a" * (64 * KIB)
    streams = _reject(monkeypatch, b'{"error":{"type":"t","message":"' + message + b'"}}')
    error = _failure(_clients()[0])
    assert str(error) == "fake:m: HTTP 400 Bad Request"
    assert [stream.bytes_read for stream in streams] == [64 * KIB + 1]


@pytest.mark.parametrize(
    "failure", [ConnectionResetError("reset"), http.client.IncompleteRead(b"")]
)
def test_a_body_that_cannot_be_read_leaves_the_status(
    failure: Exception, monkeypatch: pytest.MonkeyPatch
) -> None:
    class Broken(Stream):
        def read(self, size: int | None = -1) -> bytes:
            raise failure

    class Rejecting:
        def open(self, request: Any, timeout: float) -> Any:
            raise urllib.error.HTTPError(
                request.full_url, 400, "Bad Request", Message(), Broken(b"")
            )

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Rejecting())
    error = _failure(_clients()[0])
    assert str(error) == "fake:m: HTTP 400 Bad Request"
    assert isinstance(error.__cause__, urllib.error.HTTPError)


def test_a_body_that_is_nested_too_deeply_is_no_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    _reject(monkeypatch, b"[" * (64 * KIB))
    assert str(_failure(_clients()[0])) == "fake:m: HTTP 400 Bad Request"


def test_a_success_body_that_is_nested_too_deeply_is_not_json(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class Nested:
        def open(self, request: Any, timeout: float) -> io.BytesIO:
            return io.BytesIO(b"[" * (64 * KIB))

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Nested())
    assert str(_failure(_clients()[0])) == "fake:m: the reply is not JSON"


def test_a_server_that_sends_no_reason_gives_the_phrase_after_the_retries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def no_wait(_delay: float) -> None:
        return None

    monkeypatch.setattr("trialkit.judge._http.asyncio.sleep", no_wait)
    # The body is a JSON string, not an object: it has no `error`.
    handler, seen = answering(502, "<html>Bad gateway</html>", {"Content-Type": "text/html"})
    with server(handler) as host:
        error = _failure(openai_model(base_url=host, api_key="fake", model="m", id="fake:m"))
    assert str(error) == "fake:m: HTTP 502 Bad Gateway"
    assert isinstance(error.__cause__, urllib.error.HTTPError)
    assert error.__cause__.code == 502
    assert len(seen) == 3


@pytest.mark.parametrize("framing", ["chunked", "content-length"])
@pytest.mark.parametrize("transport", [None, urllib_transport], ids=["default", "explicit"])
def test_truncated_success_is_terminal_infrastructure_not_bad_quality(
    framing: str, transport: HttpTransport | None
) -> None:
    calls = 0

    class Truncated(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            nonlocal calls
            calls += 1
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            if framing == "chunked":
                self.send_header("Transfer-Encoding", "chunked")
                payload = b"10\r\n{"
            else:
                # The received bytes are a passing verdict, but the HTTP body is not complete.
                payload = (
                    b'{"model":"m","choices":[{"finish_reason":"stop",'
                    b'"message":{"content":"{\\"pass\\":true,\\"reason\\":\\"correct\\"}"}}]}'
                )
                self.send_header("Content-Length", str(len(payload) + 8))
            self.end_headers()
            self.wfile.write(payload)
            self.close_connection = True

        def log_message(self, *args: Any) -> None:
            pass

    with server(Truncated) as url:
        model = openai_model(base_url=url, api_key="fake", model="m", transport=transport)
        result = asyncio.run(
            run_eval(
                EvalDefinition(
                    name="truncated success",
                    dataset=Dataset(cases=[EvalCase("c", "q")]),
                    task=lambda value: "a",
                    scorers=[rubric_judge(model=model, rubric="Correct.")],
                )
            )
        )
    case = result.cases[0]
    trial = case.trials[0]
    assert case.outcome == "error"
    assert trial.error_class == "infrastructure"
    assert trial.scores == ()
    assert trial.error is not None
    assert trial.error.cause is not None
    cause = trial.error.cause.cause
    assert cause is not None
    assert cause.name == "IncompleteRead"
    assert calls == 1


@pytest.mark.parametrize(
    "declared_length", ["5", "99999999999999999999"], ids=["short", "oversized"]
)
@pytest.mark.parametrize("transport", [None, urllib_transport], ids=["default", "explicit"])
def test_truncated_error_body_does_not_suppress_retry(
    transport: HttpTransport | None, declared_length: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = 0
    delays: list[float] = []

    async def no_wait(delay: float) -> None:
        delays.append(delay)

    monkeypatch.setattr("trialkit.judge._http.asyncio.sleep", no_wait)

    class TruncatedError(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            nonlocal calls
            calls += 1
            self.rfile.read(int(self.headers["Content-Length"]))
            if calls == 1:
                self.send_response(503)
                self.send_header("Content-Length", declared_length)
                self.send_header("retry-after-ms", "125")
                payload = b"{"
            else:
                payload = (
                    b'{"model":"m","choices":[{"finish_reason":"stop","message":{"content":"ok"}}]}'
                )
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            self.close_connection = True

        def log_message(self, *args: Any) -> None:
            pass

    with server(TruncatedError) as url:
        model = openai_model(base_url=url, api_key="fake", model="m", transport=transport)
        reply = asyncio.run(model.generate(ModelRequest(messages=[])))
    assert reply.text == "ok"
    assert calls == 2
    assert delays == [0.125]


@pytest.mark.parametrize("transport", [None, urllib_transport], ids=["default", "explicit"])
def test_error_body_does_not_wait_for_bytes_after_cap(transport: HttpTransport | None) -> None:
    sent = threading.Event()
    release = threading.Event()
    detail = b'{"error":{"type":"should_not_be_reported"}}'
    prefix = detail.ljust(64 * KIB + 1, b" ")

    class StalledError(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(400)
            self.send_header("Content-Length", str(len(prefix) + 1))
            self.end_headers()
            self.wfile.write(prefix)
            self.wfile.flush()
            sent.set()
            # Leave the last byte outstanding until the model client returns.
            release.wait(5)

        def log_message(self, *args: Any) -> None:
            pass

    with server(StalledError) as url:
        model = openai_decisions(
            base_url=url + "/v1",
            api_key="fake",
            model="m",
            transport=transport,
            request_timeout_ms=500,
        )
        request = DecisionRequest({}, [{"kind": "yesNo", "name": "q1", "text": "Check?"}])
        try:
            with pytest.raises(InfrastructureError) as caught:
                asyncio.run(model.decide(request))
        finally:
            release.set()
    assert sent.is_set()
    assert str(caught.value) == "openai:m: HTTP 400 Bad Request"
