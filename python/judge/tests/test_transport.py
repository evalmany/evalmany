"""The byte seam leaves all HTTP policy in the model clients, as injected fetch does in TS."""

from __future__ import annotations

import asyncio
import errno
import json
import threading
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    DecisionRequest,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ModelRequest,
    ScoreValue,
    run_eval,
    scorer,
)
from evalmany.core.internal import call_in_thread
from evalmany.judge import (
    ModelClient,
    _http,
    anthropic_model,
    openai_decisions,
    openai_model,
    typesafe_decisions,
)
from evalmany.judge.http import HttpRequest, HttpResponse, HttpTransport
from evalmany.replay import Cassette, replay_http
from python.core.tests.support import equals

CHAT = b'{"model":"fake","choices":[{"finish_reason":"stop","message":{"content":"ok"}}]}'
RESPONSES = (
    b'{"model":"fake","status":"completed","output":'
    b'[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}'
)
MESSAGES = b'{"model":"fake","stop_reason":"end_turn","content":[{"type":"text","text":"ok"}]}'


def client(transport: HttpTransport, *, timeout: float = 120_000) -> ModelClient:
    return openai_model(
        base_url="https://model.test/v1",
        api_key="not-a-key",
        model="fake",
        transport=transport,
        request_timeout_ms=timeout,
    )


@pytest.mark.parametrize(
    ("kind", "path", "body"),
    [
        ("chat", "/v1/chat/completions", CHAT),
        ("responses", "/v1/responses", RESPONSES),
        ("anthropic", "/v1/messages", MESSAGES),
    ],
)
def test_custom_transport_receives_the_same_built_model_request(
    kind: str, path: str, body: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[HttpRequest] = []

    def upstream(request: HttpRequest) -> HttpResponse:
        seen.append(request)
        assert "not-a-key" not in repr(request)
        return HttpResponse(200, {"content-type": "application/json"}, body)

    monkeypatch.setattr(
        "urllib.request.build_opener", lambda *_: pytest.fail("custom transport must bypass urllib")
    )
    monkeypatch.setattr("evalmany.judge._http.time", SimpleNamespace(monotonic=lambda: 10.0))
    if kind == "anthropic":
        model = anthropic_model(
            api_key="not-a-key", model="fake", base_url="https://model.test/v1", transport=upstream
        )
    else:
        model = openai_model(
            api_key="not-a-key",
            model="fake",
            base_url="https://model.test/v1",
            api="responses" if kind == "responses" else "chat",
            transport=upstream,
        )
    assert asyncio.run(model.generate(ModelRequest(messages=[]))).text == "ok"
    (request,) = seen
    assert request.method == "POST"
    assert request.url == "https://model.test" + path
    assert request.timeout == 120
    assert json.loads(request.body)["model"] == "fake"
    assert any(value.endswith("not-a-key") for value in request.headers.values())


@pytest.mark.parametrize("provider", ["openai", "typesafe"])
def test_decision_clients_have_the_same_transport_seam(provider: str) -> None:
    seen: list[HttpRequest] = []

    def upstream(request: HttpRequest) -> HttpResponse:
        seen.append(request)
        answers: object = (
            [{"name": "yes", "type": "predicate", "probability": 1}]
            if provider == "openai"
            else {"yes": {"type": "noul", "noul": 1}}
        )
        return HttpResponse(200, {}, json.dumps({"model": "fake", "answers": answers}).encode())

    factory = openai_decisions if provider == "openai" else typesafe_decisions
    model = factory(api_key="unused", model="fake", transport=upstream)
    reply = asyncio.run(
        model.decide(
            DecisionRequest(
                state="answer", questions=[{"kind": "yesNo", "name": "yes", "text": "Correct?"}]
            )
        )
    )
    assert reply.answers[0]["kind"] == "yesNo"
    assert len(seen) == 1
    assert seen[0].url.endswith("/v1/decisions" if provider == "openai" else "/v1/systemone")


@pytest.mark.parametrize(
    "failure",
    [ValueError("bad transport"), TypeError("bad transport"), RuntimeError("bad transport")],
)
def test_custom_transport_exceptions_are_infrastructure_not_quality_failures(
    failure: Exception,
) -> None:
    def upstream(request: HttpRequest) -> HttpResponse:
        raise failure

    model = client(upstream)

    async def task(_: str) -> str:
        return (await model.generate(ModelRequest(messages=[]))).text

    trial = (
        asyncio.run(
            run_eval(
                EvalDefinition(
                    name="transport",
                    dataset=Dataset(cases=[EvalCase("one", "prompt")]),
                    task=task,
                    scorers=[equals],
                )
            )
        )
        .cases[0]
        .trials[0]
    )
    assert trial.outcome == "error"
    with pytest.raises(InfrastructureError, match="bad transport") as caught:
        asyncio.run(model.generate(ModelRequest(messages=[])))
    assert caught.value.__cause__ is failure


@pytest.mark.parametrize(
    ("status", "headers", "attempts"),
    [
        (400, {}, 1),
        (503, {}, 3),
        (429, {"Retry-After": "2"}, 3),
        (500, {"x-should-retry": "false"}, 1),
        (400, {"x-should-retry": "true", "retry-after-ms": "25"}, 3),
    ],
)
def test_judge_owns_status_mapping_retries_and_retry_after(
    status: int, headers: dict[str, str], attempts: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[HttpRequest] = []
    delays: list[float] = []

    async def no_wait(delay: float) -> None:
        delays.append(delay)

    monkeypatch.setattr("evalmany.judge._http.asyncio.sleep", no_wait)

    def upstream(request: HttpRequest) -> HttpResponse:
        seen.append(request)
        return HttpResponse(
            status, headers, b'{"error":{"type":"provider_error","message":"Try later"}}'
        )

    with pytest.raises(InfrastructureError, match=f"HTTP {status} provider_error: Try later"):
        asyncio.run(client(upstream).generate(ModelRequest(messages=[])))
    assert len(seen) == attempts
    assert len(delays) == attempts - 1
    if "Retry-After" in headers:
        assert delays == [2, 2]
    if "retry-after-ms" in headers:
        assert delays == [0.025, 0.025]


def test_judge_owns_network_retries_and_unreadable_reply_policy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[int] = []

    async def no_wait(delay: float) -> None:
        return None

    monkeypatch.setattr("evalmany.judge._http.asyncio.sleep", no_wait)

    def upstream(request: HttpRequest) -> HttpResponse:
        calls.append(1)
        if len(calls) < 3:
            raise OSError(errno.ECONNRESET, "reset")
        return HttpResponse(200, {}, b"not json")

    with pytest.raises(InfrastructureError, match="reply is not JSON"):
        asyncio.run(client(upstream).generate(ModelRequest(messages=[])))
    assert len(calls) == 3


@pytest.mark.parametrize("deadline_reached", [False, True])
def test_transport_timeout_distinguishes_socket_failure_from_deadline(
    monkeypatch: pytest.MonkeyPatch, *, deadline_reached: bool
) -> None:
    now = 10.0
    requests: list[HttpRequest] = []
    delays: list[float] = []
    reset = ConnectionResetError("peer reset")
    socket_timeout = TimeoutError("socket timed out")

    async def no_wait(delay: float) -> None:
        delays.append(delay)

    def upstream(request: HttpRequest) -> HttpResponse:
        nonlocal now
        requests.append(request)
        if deadline_reached:
            if len(requests) == 1:
                raise reset
            now = 11.0
        raise socket_timeout

    monkeypatch.setattr("evalmany.judge._http.time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr("evalmany.judge._http.asyncio.sleep", no_wait)
    message = "no reply in 1000 ms" if deadline_reached else "socket timed out"
    with pytest.raises(InfrastructureError, match=message) as caught:
        asyncio.run(client(upstream, timeout=1000).generate(ModelRequest(messages=[])))
    assert caught.value.__cause__ is (reset if deadline_reached else socket_timeout)
    assert len(requests) == (2 if deadline_reached else 3)
    assert len(delays) == (1 if deadline_reached else 2)


@pytest.mark.parametrize("status", [200, 400])
def test_exchange_completed_before_deadline_survives_delayed_handoff(
    status: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    now = 10.0
    detail = b'{"error":{"type":"rejected","message":"provider detail"}}'

    async def delayed_handoff(function: Callable[[], Any]) -> Any:
        nonlocal now
        try:
            await call_in_thread(function)
        finally:
            # The loop's timeout wins the wakeup, but the worker already has the outcome.
            now = 11.0
            await asyncio.Future[None]()

    async def generate() -> str:
        monkeypatch.setattr(asyncio.get_running_loop(), "time", lambda: now)
        model = client(
            lambda _: HttpResponse(status, {}, CHAT if status == 200 else detail), timeout=1000
        )
        return (await model.generate(ModelRequest(messages=[]))).text

    monkeypatch.setattr(_http, "time", SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(_http, "call_in_thread", delayed_handoff)
    if status == 200:
        assert asyncio.run(generate()) == "ok"
    else:
        with pytest.raises(InfrastructureError, match="HTTP 400 rejected: provider detail"):
            asyncio.run(generate())


def test_first_connection_failure_is_retained_when_it_reaches_the_deadline(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = 10.0
    reset = ConnectionResetError("peer reset")

    def upstream(_: HttpRequest) -> HttpResponse:
        nonlocal now
        now = 11.0
        raise reset

    monkeypatch.setattr(_http, "time", SimpleNamespace(monotonic=lambda: now))
    with pytest.raises(InfrastructureError, match="no reply in 1000 ms") as caught:
        asyncio.run(client(upstream, timeout=1000).generate(ModelRequest(messages=[])))
    assert caught.value.__cause__ is reset


def test_custom_error_body_is_still_bounded() -> None:
    body = b'{"error":{"message":"' + b"a" * (64 * 1024) + b'"}}'

    def upstream(request: HttpRequest) -> HttpResponse:
        return HttpResponse(400, {}, body)

    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(client(upstream).generate(ModelRequest(messages=[])))
    assert str(caught.value).endswith("HTTP 400 Bad Request")


def test_one_deadline_covers_a_blocking_custom_transport() -> None:
    # A real timer is the behavior under test. Events release the daemon worker without a sleep.
    started = threading.Event()
    release = threading.Event()
    ended = threading.Event()

    def upstream(request: HttpRequest) -> HttpResponse:
        started.set()
        try:
            release.wait()
            return HttpResponse(200, {}, CHAT)
        finally:
            ended.set()

    try:
        with pytest.raises(InfrastructureError, match="no reply in 50 ms"):
            asyncio.run(client(upstream, timeout=50).generate(ModelRequest(messages=[])))
        assert started.is_set()
    finally:
        release.set()
        assert ended.wait(10)


@pytest.mark.parametrize(
    "factory", [openai_model, anthropic_model, openai_decisions, typesafe_decisions]
)
@pytest.mark.parametrize("transport", [3, "wrong"])
def test_invalid_transport_fails_at_creation(factory: Callable[..., Any], transport: Any) -> None:
    with pytest.raises(TypeError, match="transport"):
        factory(base_url="https://model.test", api_key="unused", model="fake", transport=transport)


def test_expected_only_case_edits_replay_the_same_reply_but_changed_requests_miss() -> None:
    cassette: Cassette = [
        {
            "request": {
                "method": "POST",
                "url": "https://model.test/reply",
                "body": {"prompt": "route me"},
            },
            "responses": [{"status": 200, "body": {"answer": "billing"}}],
        }
    ]

    @scorer(name="answer", version="1")
    def exact_answer(case: Any, output: Any, ctx: Any) -> ScoreValue:
        passed = output == case.expected
        return ScoreValue(value=float(passed), passed=passed)

    for expected, prompt, outcome in [
        ("billing", "route me", "pass"),
        ("technical", "route me", "fail"),
        ("billing", "different request", "error"),
    ]:
        replay = replay_http(cassette)

        def task(input: str, *, replay: HttpTransport = replay) -> str:
            response = replay(
                HttpRequest(
                    "POST",
                    "https://model.test/reply",
                    {},
                    json.dumps({"prompt": input}).encode(),
                )
            )
            if response.status != 200:
                raise InfrastructureError(f"HTTP {response.status}")
            body: dict[str, str] = json.loads(response.body)
            return body["answer"]

        result = asyncio.run(
            run_eval(
                EvalDefinition(
                    name="expected-only edit",
                    dataset=Dataset(cases=[EvalCase("ticket", prompt, expected)]),
                    task=task,
                    scorers=[exact_answer],
                )
            )
        )
        assert result.cases[0].outcome == outcome


@pytest.mark.parametrize(
    ("literal", "kind"),
    [("9007199254740992", int), ("9007199254740993", float), ("1" + "0" * 400, type(None))],
)
def test_integers_in_a_reply_read_as_in_ecmascript(literal: str, kind: type) -> None:
    body = (
        b'{"model":"fake","choices":[{"finish_reason":"stop","message":{"content":"ok"}}],'
        b'"usage":{"prompt_tokens":' + literal.encode() + b',"completion_tokens":4}}'
    )

    def upstream(request: HttpRequest) -> HttpResponse:
        return HttpResponse(200, {}, body)

    usage = asyncio.run(client(upstream).generate(ModelRequest(messages=[]))).usage
    assert usage is not None
    assert usage.output_tokens == 4
    assert type(usage.input_tokens) is kind
