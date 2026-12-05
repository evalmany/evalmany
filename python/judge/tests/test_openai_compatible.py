"""One OpenAI-compatible endpoint for every port, on fake byte transports.

`spec/fixtures/openai-compatible.json` is shared with the TypeScript tests.
"""

from __future__ import annotations

import asyncio
import base64
import json
import threading
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import pytest

from python.judge.tests.support import answering, server
from trialkit.core import (
    Dataset,
    DecisionRequest,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ModelMessage,
    ModelReply,
    ModelRequest,
    ScoreValue,
    TokenUsage,
    run_eval,
    scorer,
)
from trialkit.judge import openai_compatible, openai_model
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.judge.vision import VisionRequest

_FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/openai-compatible.json").read_text(
        encoding="utf-8"
    )
)
_OPTION_NAMES = {
    "baseURL": "base_url",
    "apiKey": "api_key",
    "headers": "headers",
    "requestTimeoutMs": "request_timeout_ms",
    "fetch": "transport",
}
_USAGE_NAMES = {
    "input_tokens": "inputTokens",
    "cached_input_tokens": "cachedInputTokens",
    "output_tokens": "outputTokens",
    "reasoning_tokens": "reasoningTokens",
    "cost": "cost",
}
_WIRE = {row["port"]: row for row in _FIXTURE["wire"]}


class _Transport:
    """A fake byte transport that records requests and answers with `respond`."""

    def __init__(self, respond: Callable[[HttpRequest], HttpResponse] | None = None) -> None:
        self.requests: list[HttpRequest] = []
        self._respond = respond or (lambda _: HttpResponse(200, {}, b"{}"))

    def __call__(self, request: HttpRequest) -> HttpResponse:
        self.requests.append(request)
        return self._respond(request)


def _json_response(body: object, status: int = 200) -> Callable[[HttpRequest], HttpResponse]:
    return lambda _: HttpResponse(status, {}, json.dumps(body).encode())


def _connection(**overrides: Any) -> dict[str, Any]:
    options = {_OPTION_NAMES[name]: value for name, value in _FIXTURE["connection"].items()}
    options.update({_OPTION_NAMES.get(name, name): value for name, value in overrides.items()})
    return options


_ALL_MODELS = object()


def _create(fake: Any, models: Any = _ALL_MODELS, **overrides: Any) -> Any:
    options = _connection(**overrides)
    options.setdefault("transport", fake)
    return openai_compatible(
        models=_FIXTURE["models"] if models is _ALL_MODELS else models, **options
    )


def _vision_request(wire: Mapping[str, Any], parts: list[Any] | None = None) -> VisionRequest:
    raw = wire["input"]
    return VisionRequest(
        raw["system"],
        [_vision_part(part) for part in (raw["parts"] if parts is None else parts)],
        raw["jsonSchema"],
    )


def _vision_part(part: Mapping[str, Any]) -> Any:
    if part["type"] == "text":
        return dict(part)
    return {
        "type": "image",
        "media_type": part["mediaType"],
        "bytes": base64.b64decode(part["base64"]),
    }


def _model_request(raw: Mapping[str, Any]) -> ModelRequest:
    return ModelRequest(
        [ModelMessage(**message) for message in raw["messages"]],
        temperature=raw.get("temperature"),
        max_output_tokens=raw.get("maxOutputTokens"),
    )


async def _call(ports: dict[str, Any], port: str, wire: Mapping[str, Any]) -> Any:
    raw = wire["input"]
    if port == "model":
        return await ports["model"].generate(_model_request(raw))
    if port == "decisions":
        return await ports["decisions"].decide(DecisionRequest(raw["state"], raw["questions"]))
    if port == "vision":
        return await ports["vision"].generate(_vision_request(wire))
    return await ports["embedding"].embed(raw)


def _usage(usage: TokenUsage | None) -> dict[str, Any] | None:
    if usage is None:
        return None
    values = {name: getattr(usage, name) for name in _USAGE_NAMES}
    return {_USAGE_NAMES[name]: value for name, value in values.items() if value is not None}


def _as_fixture(port: str, reply: Any) -> dict[str, Any]:
    if port == "decisions":
        data: dict[str, Any] = {"model": reply.model, "answers": list(reply.answers)}
    elif port == "embedding":
        data = {"vectors": [list(vector) for vector in reply.vectors]}
    else:
        data = {"text": reply.text, "model": reply.model}
        if reply.json is not None:
            data["json"] = reply.json
    usage = _usage(reply.usage)
    return {**data, "usage": usage} if usage else data


@pytest.mark.parametrize("row", _FIXTURE["creation"], ids=lambda row: row["id"])
def test_creation_builds_only_the_named_ports(row: dict[str, Any]) -> None:
    transport = _Transport()
    if "error" in row:
        with pytest.raises(TypeError) as caught:
            _create(transport, row["models"])
        assert str(caught.value) == f"openai_compatible: {row['error']}"
    else:
        assert sorted(_create(transport, row["models"])) == sorted(row["ports"])
    assert transport.requests == []


@pytest.mark.parametrize("row", _FIXTURE["wire"], ids=lambda row: row["port"])
def test_every_port_uses_one_connection(row: dict[str, Any]) -> None:
    transport = _Transport(_json_response(row["response"]))
    ports = _create(transport)
    assert transport.requests == []
    assert sorted(ports) == ["decisions", "embedding", "model", "vision"]
    assert ports[row["port"]].id == row["id"]
    reply = asyncio.run(_call(ports, row["port"], row))
    assert _as_fixture(row["port"], reply) == row["reply"]
    [request] = transport.requests
    assert request.method == _FIXTURE["method"]
    assert request.url == _FIXTURE["connection"]["baseURL"].rstrip("/") + row["path"]
    assert {name.lower(): value for name, value in request.headers.items()} == _FIXTURE[
        "requestHeaders"
    ]
    # Each attempt gets the time that is left of the one deadline.
    assert 0 < request.timeout <= _FIXTURE["connection"]["requestTimeoutMs"] / 1000
    assert json.loads(request.body) == row["request"]


@pytest.mark.parametrize("row", _FIXTURE["chatReplyErrors"], ids=lambda row: row["id"])
@pytest.mark.parametrize("port", ["model", "vision"])
def test_chat_ports_reject_a_chat_reply(row: dict[str, Any], port: str) -> None:
    transport = _Transport(_json_response(row["response"]))
    ports = _create(transport)
    call = (
        ports["model"].generate(ModelRequest([]))
        if port == "model"
        else ports["vision"].generate(_vision_request(_WIRE["vision"]))
    )
    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(call)
    assert row["error"] in str(caught.value)
    assert _usage(getattr(caught.value, "usage", None)) == row.get("usage")
    assert len(transport.requests) == 1


@pytest.mark.parametrize("row", _FIXTURE["chatReplyErrors"], ids=lambda row: row["id"])
def test_standalone_text_client_rejects_the_same_chat_replies(row: dict[str, Any]) -> None:
    handler, seen = answering(200, row["response"])
    with server(handler) as host:
        model = openai_model(base_url=host, api_key="fake", model="m")
        with pytest.raises(InfrastructureError) as caught:
            asyncio.run(model.generate(ModelRequest([ModelMessage("user", "hi")])))
    assert row["error"] in str(caught.value)
    assert _usage(getattr(caught.value, "usage", None)) == row.get("usage")
    assert len(seen) == 1


@pytest.mark.parametrize("row", _FIXTURE["invalidVisionParts"], ids=lambda row: row["id"])
def test_vision_rejects_an_invalid_part_before_transport(row: dict[str, Any]) -> None:
    transport = _Transport()
    vision = _create(transport, {"vision": "m"})["vision"]
    request = _vision_request(_WIRE["vision"], [row["part"]])
    with pytest.raises(TypeError, match=r"parts\[0\]") as caught:
        asyncio.run(vision.generate(request))
    assert row["error"] in str(caught.value)
    assert transport.requests == []


def test_vision_leaves_image_bytes_unchanged_for_a_large_image() -> None:
    transport = _Transport(_json_response(_WIRE["vision"]["response"]))
    vision = _create(transport, {"vision": "m"})["vision"]
    png = base64.b64decode(_WIRE["vision"]["input"]["parts"][1]["base64"])
    data = png + b"\xff" * 90_000
    request = VisionRequest(
        "s",
        [{"type": "image", "media_type": "image/png", "bytes": data}],
        _WIRE["vision"]["input"]["jsonSchema"],
    )
    asyncio.run(vision.generate(request))
    [message] = json.loads(transport.requests[0].body)["messages"][1:]
    assert message["content"] == [
        {
            "type": "image_url",
            "image_url": {"url": "data:image/png;base64," + base64.b64encode(data).decode()},
        }
    ]


def test_headers_are_copied_at_creation() -> None:
    transport = _Transport(_json_response(_WIRE["model"]["response"]))
    headers = {"X-Project": "first"}
    model = _create(transport, {"text": "m"}, headers=headers)["model"]
    headers["X-Project"] = "second"
    asyncio.run(model.generate(ModelRequest([])))
    assert transport.requests[0].headers["X-Project"] == "first"


def test_default_transport_sends_the_shared_headers_to_a_vision_server() -> None:
    wire = _WIRE["vision"]
    handler, seen = answering(200, wire["response"])
    with server(handler) as host:
        options: dict[str, Any] = {
            "base_url": host + "/v1/",
            "api_key": "fixture-key",
            "headers": {"X-Project": "evals"},
            "models": {"vision": "fixture-vision"},
        }
        reply = asyncio.run(openai_compatible(**options)["vision"].generate(_vision_request(wire)))
    assert _as_fixture("vision", reply) == wire["reply"]
    assert seen[0].path == "/v1/chat/completions"
    assert seen[0].headers["X-Project"] == "evals"
    assert seen[0].headers["Authorization"] == "Bearer fixture-key"
    assert seen[0].body == wire["request"]


class _Secret:
    def __repr__(self) -> str:
        return "https://user:object-secret@gateway.example.test/v1"


_BAD_OPTIONS = [
    *(
        (
            row["id"],
            {_OPTION_NAMES[name]: value for name, value in row["overrides"].items()},
            _OPTION_NAMES[row["option"]],
            row["error"],
            row.get("redacts", []),
        )
        for row in _FIXTURE["connectionErrors"]
    ),
    (
        "url-object",
        {"base_url": _Secret()},
        "base_url",
        "a redacted URL",
        ["object-secret"],
    ),
    (
        "url-with-overlong-port",
        {"base_url": "https://gateway.example.test:" + "9" * 5000 + "/port-path-secret"},
        "base_url",
        "a redacted URL",
        ["port-path-secret"],
    ),
    ("bad-transport", {"transport": False}, "transport", "got false", []),
    (
        "duplicate-header",
        {"headers": {"X-One": "1", "x-one": "2"}},
        "headers",
        "x-one",
        [],
    ),
    (
        "newline-in-header",
        {"headers": {"X-One": "line\nbreak"}},
        "headers",
        "X-One",
        [],
    ),
    (
        "non-ascii-header",
        {"headers": {"X-\u212a": "1"}},
        "headers",
        "valid HTTP field",
        [],
    ),
    ("headers-not-a-mapping", {"headers": ["X-One"]}, "headers", "mapping", []),
    ("unknown-option", {"typo": True}, "typo", "not an option", []),
    (
        "timeout-too-long",
        {"request_timeout_ms": 2_147_483_648},
        "request_timeout_ms",
        "2147483647",
        [],
    ),
]


@pytest.mark.parametrize(
    ("overrides", "option", "error", "redacts"),
    [row[1:] for row in _BAD_OPTIONS],
    ids=[row[0] for row in _BAD_OPTIONS],
)
def test_a_bad_connection_option_is_misuse_at_creation(
    overrides: dict[str, Any], option: str, error: str, redacts: list[str]
) -> None:
    transport = _Transport()
    with pytest.raises(TypeError) as caught:
        _create(transport, **overrides)
    message = str(caught.value)
    assert message.startswith("openai_compatible: ")
    assert option in message
    assert error in message
    assert not any(secret in message for secret in redacts)
    assert _FIXTURE["connection"]["apiKey"] not in message
    assert transport.requests == []

    _assert_factory_misuse(lambda: _create(transport, **overrides))


def _assert_factory_misuse(create: Callable[[], object]) -> None:
    # A task that calls the factory ends in `error` with the misuse class, not in `fail`.

    scored: list[object] = []

    @scorer(name="unreached", version="1")
    def unreached(case: EvalCase[Any, Any], output: object, ctx: Any) -> ScoreValue:
        scored.append(output)
        return ScoreValue(1.0, passed=True)

    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="provider-setup",
                dataset=Dataset(cases=[EvalCase("setup", "")]),
                task=lambda _: create(),
                scorers=[unreached],
            )
        )
    )
    trial = run.cases[0].trials[0]
    assert (trial.outcome, trial.error_class) == ("error", "misuse")
    assert scored == []


@pytest.mark.parametrize(
    ("option", "typo"), [("base_url", "baseURL"), ("api_key", "apiKey"), ("models", "model")]
)
def test_misspelled_required_option_is_misuse(option: str, typo: str) -> None:
    options = {**_connection(), "models": _FIXTURE["models"]}
    options[typo] = options.pop(option)

    def create() -> object:
        return openai_compatible(**options)

    with pytest.raises(TypeError, match=rf"^openai_compatible: {typo} is not an option$"):
        create()
    _assert_factory_misuse(create)


@pytest.mark.parametrize("url", _FIXTURE["validBaseUrls"])
def test_a_usable_base_url_is_accepted(url: str) -> None:
    transport = _Transport(_json_response(_WIRE["model"]["response"]))
    model = _create(transport, {"text": "m"}, baseURL=url)["model"]
    asyncio.run(model.generate(ModelRequest([])))
    assert transport.requests[0].url == urlsplit(url).geturl().rstrip("/") + "/chat/completions"


def test_factory_accepts_a_base_url_allowed_by_urlsplit_without_embedding_rules() -> None:
    url = "https://%67ateway.example.test:/café/v1"
    transport = _Transport(_json_response(_WIRE["embedding"]["response"]))
    ports = _create(transport, base_url=url)
    reply = asyncio.run(_call(ports, "embedding", _WIRE["embedding"]))
    assert _as_fixture("embedding", reply) == _WIRE["embedding"]["reply"]
    assert transport.requests[0].url == url + "/embeddings"


def test_a_redacted_url_hides_malformed_userinfo() -> None:
    with pytest.raises(TypeError) as caught:
        _create(
            _Transport(),
            {"text": "m"},
            baseURL="https:////user:dummy-password@gateway.example.test/v1",
        )
    assert str(caught.value) == (
        "openai_compatible: base_url must be an HTTP(S) URL with a host and without credentials, "
        "query or fragment, got a redacted URL"
    )


def test_chat_status_errors_keep_the_provider_diagnostic() -> None:
    transport = _Transport(
        _json_response({"error": {"type": "invalid_request", "message": "No vision"}}, 400)
    )
    vision = _create(transport, {"vision": "m"})["vision"]
    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(vision.generate(_vision_request(_WIRE["vision"])))
    assert str(caught.value) == "gateway:m: HTTP 400 invalid_request: No vision"


@pytest.mark.parametrize("port", _FIXTURE["cancellation"]["ports"])
def test_caller_cancellation_propagates_and_discards_the_late_reply(port: str) -> None:
    async def exercise() -> None:
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = threading.Event()

        def send(_: HttpRequest) -> HttpResponse:
            loop.call_soon_threadsafe(started.set)
            release.wait()
            return HttpResponse(200, {}, b"not json")

        ports = _create(send)
        pending = asyncio.create_task(_call(ports, port, _WIRE[port]))
        try:
            await started.wait()
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
        finally:
            release.set()

    asyncio.run(exercise())


def test_decisions_discard_a_success_when_cancellation_races_transport_completion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    wait_for = asyncio.wait_for
    replies: list[object] = []

    async def cancel_after_wait(*args: Any, **kwargs: Any) -> Any:
        reply = await wait_for(*args, **kwargs)
        # Model a wait completing at the same time as cancellation, as can happen on Python 3.11.
        pending = asyncio.current_task()
        assert pending is not None
        pending.cancel("caller cancelled")
        return reply

    async def decide() -> None:
        ports = _create(_Transport(_json_response(_WIRE["decisions"]["response"])))
        replies.append(await _call(ports, "decisions", _WIRE["decisions"]))

    async def exercise() -> None:
        with pytest.raises(asyncio.CancelledError):
            await asyncio.create_task(decide())

    monkeypatch.setattr(asyncio, "wait_for", cancel_after_wait)
    asyncio.run(exercise())
    assert replies == []


def test_the_deadline_covers_the_call() -> None:
    release = threading.Event()

    def send(_: HttpRequest) -> HttpResponse:
        release.wait()
        return HttpResponse(200, {}, b"{}")

    vision = _create(send, {"vision": "m"}, requestTimeoutMs=30)["vision"]
    try:
        # A real timer: the test is about the deadline of a stalled transport.
        with pytest.raises(InfrastructureError, match="gateway:m: no reply in 30 ms"):
            asyncio.run(vision.generate(_vision_request(_WIRE["vision"])))
    finally:
        release.set()


def test_text_reply_model_is_the_standalone_client_reply() -> None:
    transport = _Transport(_json_response(_WIRE["model"]["response"]))
    reply = asyncio.run(_create(transport, {"text": "m"})["model"].generate(ModelRequest([])))
    assert reply == ModelReply("Hello.", "text-snapshot", None, TokenUsage(7, output_tokens=2))


def test_a_choice_error_with_a_finished_answer_is_still_an_error() -> None:
    response = {
        "model": "m",
        "choices": [
            {
                "message": {"content": "partial"},
                "finish_reason": "stop",
                "error": {"code": "overloaded", "message": "Provider disconnected"},
            }
        ],
    }
    handler, _ = answering(200, response)
    with server(handler) as host:
        model = openai_model(base_url=host, api_key="fake", model="m")
        with pytest.raises(InfrastructureError, match="provider error overloaded: Provider disc"):
            asyncio.run(model.generate(ModelRequest([ModelMessage("user", "hi")])))


@pytest.mark.parametrize("api", ["chat", "responses"])
def test_standalone_text_client_propagates_cancellation_and_discards_the_late_reply(
    api: str,
) -> None:
    async def exercise() -> None:
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = threading.Event()

        def send(_: HttpRequest) -> HttpResponse:
            loop.call_soon_threadsafe(started.set)
            release.wait()
            return HttpResponse(200, {}, b"not json")

        model = openai_model(
            base_url="https://gateway.example.test/v1",
            api_key="fake",
            model="m",
            api="chat" if api == "chat" else "responses",
            transport=send,
        )
        pending = asyncio.create_task(model.generate(ModelRequest([])))
        try:
            await started.wait()
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
        finally:
            release.set()

    asyncio.run(exercise())
