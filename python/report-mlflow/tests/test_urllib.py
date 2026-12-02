"""End-to-end tests of the default transport: a real HTTP server in this process, on 127.0.0.1.

The server is the fake of the REST API behind `http.server`. Nothing leaves the machine. The tests
of a time limit are about a real timer, so they wait for a short time (50 to 200 ms).
"""

from __future__ import annotations

import io
import json
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Iterator
from contextlib import contextmanager
from http.client import HTTPResponse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from socket import SocketIO, socket
from types import SimpleNamespace
from typing import Any, Literal, cast

import pytest
from mlflow_fake import Call, FakeMlflow, MlflowHttpServer, latest_metrics
from mlflow_support import (
    CREATE,
    LOG,
    UPDATE,
    asynctest,
    calls_to,
    capitals,
    only_run,
    run_with,
    tiny,
)

from trialkit.core import InfrastructureError
from trialkit.report_mlflow import (
    HttpRequest,
    HttpResponse,
    load_prompt,
    mlflow_reporter,
    upload_jsonl,
)
from trialkit.report_mlflow._http import _read, urllib_transport


@pytest.fixture(autouse=True)
def no_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    """A machine that has a proxy must not send the requests of a test to it."""
    monkeypatch.setattr(urllib.request, "getproxies", dict)


@pytest.fixture
def mlflow() -> Iterator[MlflowHttpServer]:
    with MlflowHttpServer(FakeMlflow(experiments=[("7", "evals")], token="secret")) as running:
        yield running


@pytest.fixture
def plain() -> Iterator[MlflowHttpServer]:
    """A server that needs no token."""
    with MlflowHttpServer(FakeMlflow(experiments=[("7", "evals")])) as running:
        yield running


@contextmanager
def redirecting(status: int, location: str) -> Iterator[tuple[str, list[str | None]]]:
    """A server that answers each request with the status and a `Location` header. It yields the
    URL of the server, and the `authorization` header of each request that it got."""
    seen: list[str | None] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self._redirect()

        def do_POST(self) -> None:
            self._redirect()

        def _redirect(self) -> None:
            seen.append(self.headers.get("authorization"))
            length = int(self.headers.get("content-length") or 0)
            self.rfile.read(length)
            self.send_response(status)
            self.send_header("location", location)
            self.send_header("content-length", "0")
            self.end_headers()

        def log_message(self, format: str, *args: Any) -> None:
            """Writes nothing, so that the output of the tests stays clean."""

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    # `shutdown()` waits for one poll of the server: 0.5 s by default, as in `mlflow_fake.py`.
    thread = threading.Thread(
        target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
    )
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", seen
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


class TestAWholeRunOverHttp:
    @asynctest
    async def test_sends_the_requests_of_a_run_and_the_server_has_the_run(
        self, mlflow: MlflowHttpServer
    ) -> None:
        reporter = mlflow_reporter(host=mlflow.host, experiment_id="7", token="secret")

        events, result = await run_with(reporter)

        assert result.reporter_errors == ()
        fake = mlflow.fake
        run = only_run(fake)
        assert run.status == "FINISHED"
        assert run.tags["trialkit.run_id"] == events[0]["runId"]
        assert latest_metrics(run)["cases.pass"] == 3
        assert len(fake.assessments) == 13
        sequence = [(call.method, call.path) for call in fake.calls[:4]]
        assert sequence == [
            ("POST", CREATE),
            ("POST", LOG),
            ("POST", LOG),
            ("POST", UPDATE),
        ]

    @asynctest
    async def test_sends_the_headers_and_a_json_body(self, mlflow: MlflowHttpServer) -> None:
        reporter = mlflow_reporter(host=mlflow.host, experiment_id="7", token="secret")

        await run_with(reporter, tiny())

        for call in mlflow.fake.calls:
            assert call.headers["authorization"] == "Bearer secret"
            assert call.headers["accept"] == "application/json"
            assert call.headers["content-type"] == "application/json"
            assert int(call.headers["content-length"]) > 0

    @asynctest
    async def test_sends_text_that_is_not_ascii_as_it_is(self, mlflow: MlflowHttpServer) -> None:
        reporter = mlflow_reporter(host=mlflow.host, experiment_id="7", token="secret")

        await run_with(reporter, tiny(), labels={"model": "日本語 🎉 naïve"})

        assert only_run(mlflow.fake).tags["trialkit.label.model"] == "日本語 🎉 naïve"

    @asynctest
    async def test_looks_an_experiment_up_by_a_name_that_a_url_must_encode(
        self, mlflow: MlflowHttpServer
    ) -> None:
        name = "/Shared/trialkit evals (new)?a=b&c#d+é"
        reporter = mlflow_reporter(host=mlflow.host, experiment_name=name, token="secret")

        _, result = await run_with(reporter, tiny())

        assert result.reporter_errors == ()
        fake = mlflow.fake
        (lookup,) = [call for call in fake.calls if call.method == "GET"]
        assert lookup.query == {"experiment_name": name}
        (created,) = calls_to(fake, "POST", "/api/2.0/mlflow/experiments/create")
        assert created.body == {"name": name}

    @asynctest
    async def test_sends_a_trace_id_that_has_a_slash_in_the_path(
        self, mlflow: MlflowHttpServer
    ) -> None:
        reporter = mlflow_reporter(host=mlflow.host, experiment_id="7", token="secret")
        definition = tiny("with/slash")

        await run_with(reporter, definition)

        (item,) = mlflow.fake.assessments
        assert item.trace_id == "tr-with/slash"

    @asynctest
    async def test_sends_the_runs_of_files_too(
        self, mlflow: MlflowHttpServer, tmp_path: Any
    ) -> None:
        from trialkit.core import jsonl_file, run_eval

        await run_eval(capitals(), reporters=[jsonl_file(dir=tmp_path)])

        result = await upload_jsonl([tmp_path], host=mlflow.host, experiment_id="7", token="secret")

        assert len(result.runs) == 1
        assert only_run(mlflow.fake).status == "FINISHED"


class TestAnErrorOverHttp:
    @asynctest
    async def test_is_a_401_with_the_code_of_the_server_when_the_token_is_wrong(
        self, mlflow: MlflowHttpServer
    ) -> None:
        reporter = mlflow_reporter(host=mlflow.host, experiment_id="7", token="s3cr3t-token")

        _, result = await run_with(reporter, tiny())

        (error,) = result.reporter_errors
        assert error.name == "InfrastructureError"
        assert "POST /api/2.0/mlflow/runs/create returned 401" in error.message
        assert "UNAUTHENTICATED" in error.message
        # The error never holds the token.
        assert "s3cr3t-token" not in error.message

    @asynctest
    async def test_is_a_500_with_the_start_of_the_body(self) -> None:
        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            return HttpResponse(500, b"database is down")

        with MlflowHttpServer(FakeMlflow(intercept=intercept)) as down:
            reporter = mlflow_reporter(host=down.host, experiment_id="7")

            _, result = await run_with(reporter, tiny())

        assert result.reporter_errors[0].message == (
            "mlflow: POST /api/2.0/mlflow/runs/create returned 500: database is down"
        )

    @asynctest
    async def test_is_a_failed_connection_when_the_server_closes_it_without_a_reply(self) -> None:
        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            # The handler of the server raises: it closes the connection and sends no reply.
            raise RuntimeError("dropped")

        with MlflowHttpServer(FakeMlflow(intercept=intercept)) as dropping:
            reporter = mlflow_reporter(host=dropping.host, experiment_id="7")

            _, result = await run_with(reporter, tiny())

        (error,) = result.reporter_errors
        assert error.name == "InfrastructureError"
        assert error.message.startswith("mlflow: POST /api/2.0/mlflow/runs/create failed: ")
        assert error.cause is None

    @asynctest
    async def test_is_clear_when_the_server_replies_with_a_page_that_is_not_json(self) -> None:
        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            return HttpResponse(200, b"<html>Sign in</html>")

        with MlflowHttpServer(FakeMlflow(intercept=intercept)) as proxy:
            reporter = mlflow_reporter(host=proxy.host, experiment_id="7")

            _, result = await run_with(reporter, tiny())

        assert "replied with text that is not JSON: <html>Sign in</html>" in (
            result.reporter_errors[0].message
        )

    @asynctest
    async def test_gets_no_reply_from_a_server_that_does_not_answer_and_names_the_limit(
        self,
    ) -> None:
        release = threading.Event()

        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            # The server accepts the request and does not answer, until the test ends.
            release.wait(30)
            return None

        with MlflowHttpServer(FakeMlflow(intercept=intercept)) as silent:
            reporter = mlflow_reporter(host=silent.host, experiment_id="7", request_timeout_ms=100)
            try:
                _, result = await run_with(reporter, tiny())
            finally:
                release.set()

        (error,) = result.reporter_errors
        assert error.name == "InfrastructureError"
        assert error.message == (
            "mlflow: POST /api/2.0/mlflow/runs/create failed: no reply within 100 ms"
        )

    @asynctest
    async def test_is_a_redirect_that_is_not_followed_and_the_token_stays_home(
        self, plain: MlflowHttpServer
    ) -> None:
        target = plain.host + "/api/2.0/mlflow/runs/create"
        with redirecting(302, target) as (source, seen):
            reporter = mlflow_reporter(host=source, experiment_id="7", token="secret")

            _, result = await run_with(reporter, tiny())

        (error,) = result.reporter_errors
        assert error.message.startswith("mlflow: POST /api/2.0/mlflow/runs/create returned 302")
        assert set(seen) == {"Bearer secret"}
        assert plain.fake.calls == []


class TestTheUrllibTransport:
    def request(self, url: str, **fields: Any) -> HttpRequest:
        arguments: dict[str, Any] = {"method": "GET", "headers": {}, "body": None, "timeout": 5.0}
        return HttpRequest(**{**arguments, **fields, "url": url})

    def test_returns_a_reply_with_a_status_that_is_not_2xx_and_does_not_raise(
        self, plain: MlflowHttpServer
    ) -> None:
        reply = urllib_transport(self.request(plain.host + "/api/2.0/mlflow/nothing"))

        assert reply.status == 404
        assert b"ENDPOINT_NOT_FOUND" in reply.body

    def test_returns_the_whole_body_of_a_reply_that_has_many_chunks(self) -> None:
        big = "x" * 300_000

        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            return HttpResponse(200, big.encode())

        with MlflowHttpServer(FakeMlflow(intercept=intercept)) as server:
            reply = urllib_transport(self.request(server.host + "/api/2.0/mlflow/anything"))

        assert reply.status == 200
        assert reply.body == big.encode()

    def test_raises_for_a_server_that_does_not_answer_in_the_time_it_is_given(self) -> None:
        release = threading.Event()

        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            release.wait(30)
            return None

        with MlflowHttpServer(FakeMlflow(intercept=intercept)) as silent:
            try:
                with pytest.raises((TimeoutError, urllib.error.URLError)):
                    urllib_transport(self.request(silent.host + "/x", timeout=0.1))
            finally:
                release.set()

    def test_follows_the_proxy_settings_of_the_environment_as_urllib_does(
        self, plain: MlflowHttpServer, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # A proxy gets the whole URL in the request line. This one is the fake server: it does not
        # know the endpoint, and answers 404. The request reached it, and not the host of the URL.
        monkeypatch.setattr(urllib.request, "getproxies", lambda: {"http": plain.host})

        reply = urllib_transport(self.request("http://mlflow.example.test/api/2.0/mlflow/x"))

        assert reply.status == 404
        (call,) = plain.fake.calls
        assert call.url == "http://mlflow.example.test/api/2.0/mlflow/x"
        assert call.headers["host"] == "mlflow.example.test"

    @pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
    def test_follows_no_redirect_and_never_sends_the_token_to_the_target(
        self, status: int, plain: MlflowHttpServer
    ) -> None:
        # The target is the fake server: a followed redirect would reach it, with the token.
        target = plain.host + "/api/2.0/mlflow/runs/create"
        headers = {"authorization": "Bearer secret", "content-type": "application/json"}
        with redirecting(status, target) as (source, seen):
            reply = urllib_transport(
                self.request(
                    source + "/api/2.0/mlflow/runs/create",
                    method="POST",
                    headers=headers,
                    body=b"{}",
                )
            )

        assert reply.status == status
        assert seen == ["Bearer secret"]
        assert plain.fake.calls == []


class WireSocket:
    def __init__(self, wire: bytes) -> None:
        self.wire = wire

    def makefile(self, *args: Any, **kwargs: Any) -> io.BytesIO:
        return io.BytesIO(self.wire)


def response_of(wire: bytes) -> HTTPResponse:
    # HTTPResponse only uses makefile here; its socket-only annotation excludes this wire fixture.
    source = cast("socket", WireSocket(wire))
    response = HTTPResponse(source)
    response.begin()
    return response


@asynctest
async def test_public_request_refuses_a_truncated_body_that_is_valid_json(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    body = json.dumps(
        {
            "model_version": {
                "name": "one",
                "version": "1",
                "tags": [
                    {"key": "mlflow.prompt.is_prompt", "value": "true"},
                    {"key": "mlflow.prompt.text", "value": "hello"},
                ],
            }
        }
    ).encode()
    response = response_of(
        f"HTTP/1.1 200 OK\r\nContent-Length: {len(body) + 6}\r\n\r\n".encode() + body
    )
    monkeypatch.setattr(
        urllib.request,
        "build_opener",
        lambda *args: SimpleNamespace(open=lambda *args, **kwargs: response),
    )
    with pytest.raises(InfrastructureError, match="failed: transport failed"):
        await load_prompt(host="http://mlflow.test", name="one", version=1)


@pytest.mark.parametrize(
    ("framing", "body"),
    [
        (b"Content-Length: 0\r\n", b""),
        (b"Content-Length: 2\r\n", b"{}"),
        (b"", b"{}"),
        (b"Transfer-Encoding: chunked\r\n", b"2\r\n{}\r\n0\r\n\r\n"),
    ],
)
def test_body_reader_preserves_complete_empty_unknown_and_chunked_bodies(
    framing: bytes, body: bytes
) -> None:
    response = response_of(b"HTTP/1.1 200 OK\r\n" + framing + b"\r\n" + body)
    assert _read(response, time.monotonic() + 1, 1) == (b"{}" if body else b"")


@pytest.mark.parametrize("last_read_at", [0.099, 0.1, 0.16])
def test_body_reader_checks_budget_even_when_read_returns_eof(
    monkeypatch: pytest.MonkeyPatch, last_read_at: float
) -> None:
    from trialkit.report_mlflow import _http

    now = 0.0

    class Reply:
        length = None
        fp = None

        def read1(self, _size: int) -> bytes:
            nonlocal now
            if now == 0:
                now = 0.08
                return b"{}"
            now = last_read_at
            return b""

    monkeypatch.setattr(_http, "time", SimpleNamespace(monotonic=lambda: now))
    if last_read_at >= 0.1:
        with pytest.raises(TimeoutError, match="100 ms"):
            _read(Reply(), 0.1, 0.1)
    else:
        assert _read(Reply(), 0.1, 0.1) == b"{}"


def test_chunk_framing_cannot_spend_the_body_budget_on_several_socket_reads(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from trialkit.report_mlflow import _http

    now = 0.0
    timeouts: list[float] = []
    wire = iter(
        (
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n",
            b"0",
            b"\r",
            b"\n",
            b"\r\n",
        )
    )

    class DripSocket:
        def makefile(self, mode: Literal["rb"]) -> io.BufferedReader:
            return io.BufferedReader(SocketIO(cast("socket", self), mode))

        def settimeout(self, timeout: float) -> None:
            timeouts.append(timeout)

        def recv_into(self, buffer: memoryview) -> int:
            nonlocal now
            interval = 0.04
            if timeouts and timeouts[-1] < interval:
                now += timeouts[-1]
                raise TimeoutError("socket timed out")
            now += interval
            chunk = next(wire)
            buffer[: len(chunk)] = chunk
            return len(chunk)

        def _decref_socketios(self) -> None:
            pass  # The socket owns no OS resources.

    response = HTTPResponse(cast("socket", DripSocket()))
    response.begin()
    now = 0.0
    monkeypatch.setattr(_http, "time", SimpleNamespace(monotonic=lambda: now))
    with response, pytest.raises(TimeoutError):
        _read(response, 0.1, 0.1)
    assert now == pytest.approx(0.1)
    assert timeouts == pytest.approx([0.1, 0.06, 0.02])
