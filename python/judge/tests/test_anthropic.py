"""`anthropic_model` against a local server: the request, the id, the options and the refusals."""

from __future__ import annotations

import asyncio
from typing import Any

import pytest

from python.judge.tests.support import Seen, answering, score_judge, server
from trialkit.core import InfrastructureError, ModelReply
from trialkit.core._errors import error_class, is_misuse
from trialkit.judge import JsonSchema, ModelMessage, ModelRequest, anthropic_model, rubric_judge

ANSWER = {
    "model": "claude-test",
    "stop_reason": "end_turn",
    "content": [{"type": "text", "text": "ok"}],
}
SCHEMA: JsonSchema = {"name": "verdict", "schema": {"type": "object"}}
HI = ModelMessage("user", "Hi")


def _generate(request: ModelRequest, **options: Any) -> tuple[ModelReply, list[Seen]]:
    handler, seen = answering(200, ANSWER)
    with server(handler) as host:
        model = anthropic_model(base_url=host + "/v1", api_key="fake-key", model="m", **options)
        return asyncio.run(model.generate(request)), seen


def test_the_request_maps_messages_settings_and_schema() -> None:
    messages = [
        ModelMessage("system", "One"),
        ModelMessage("system", "Two"),
        HI,
        ModelMessage("assistant", "Hello"),
        ModelMessage("user", "Bye"),
    ]
    reply, seen = _generate(
        ModelRequest(messages=messages, json_schema=SCHEMA, max_output_tokens=20)
    )
    (request,) = seen
    assert request.path == "/v1/messages"
    assert request.headers["x-api-key"] == "fake-key"
    assert request.headers["anthropic-version"] == "2026-10-21"
    assert request.headers["content-type"] == "application/json"
    assert request.body == {
        "model": "m",
        "system": "One\n\nTwo",
        "messages": [
            {"role": "user", "content": "Hi"},
            {"role": "assistant", "content": "Hello"},
            {"role": "user", "content": "Bye"},
        ],
        "max_tokens": 20,
        "output_config": {"format": {"type": "json_schema", "schema": {"type": "object"}}},
    }
    assert (reply.text, reply.model) == ("ok", "claude-test")


def test_a_request_without_settings_has_the_default_token_limit_and_nothing_else() -> None:
    _, seen = _generate(ModelRequest(messages=[HI]))
    assert seen[0].body == {
        "model": "m",
        "messages": [{"role": "user", "content": "Hi"}],
        "max_tokens": 4096,
    }


@pytest.mark.parametrize("temperature", [0, 0.7])
def test_temperature_is_refused_before_the_call(temperature: float) -> None:
    handler, seen = answering(200, ANSWER)
    with server(handler) as host:
        model = anthropic_model(base_url=host + "/v1", api_key="fake-key", model="m")
        request = ModelRequest(messages=[HI], temperature=temperature)
        with pytest.raises(TypeError, match="refuses temperature") as caught:
            asyncio.run(model.generate(request))
    assert f"got {temperature}." in str(caught.value)
    assert is_misuse(caught.value)
    assert error_class(caught.value) == "error"
    judge = rubric_judge(model=model, rubric="r", temperature=temperature)
    with pytest.raises(InfrastructureError) as wrapped:
        score_judge(judge)
    assert isinstance(wrapped.value.__cause__, TypeError)
    assert "refuses temperature" in str(wrapped.value)
    assert seen == []


def test_a_system_message_after_another_role_is_refused_before_the_call() -> None:
    handler, seen = answering(200, ANSWER)
    with server(handler) as host:
        model = anthropic_model(base_url=host + "/v1", api_key="fake-key", model="m")
        request = ModelRequest(messages=[HI, ModelMessage("system", "late")])
        with pytest.raises(TypeError, match="system messages must precede") as caught:
            asyncio.run(model.generate(request))
    assert is_misuse(caught.value)
    assert seen == []


def test_the_id_is_the_provider_and_the_model_unless_the_caller_gives_one() -> None:
    assert anthropic_model(api_key="k", model="claude-haiku-5-5").id == "anthropic:claude-haiku-5-5"
    assert anthropic_model(api_key="k", model="m", id="bedrock:m").id == "bedrock:m"


@pytest.mark.parametrize("suffix", ["/proxy/v1", "/proxy/v1/"])
def test_the_base_url_keeps_its_path(suffix: str) -> None:
    handler, seen = answering(200, ANSWER)
    with server(handler) as host:
        model = anthropic_model(base_url=host + suffix, api_key="fake-key", model="m")
        asyncio.run(model.generate(ModelRequest(messages=[HI])))
    assert [request.path for request in seen] == ["/proxy/v1/messages"]


@pytest.mark.parametrize(
    ("options", "error", "message"),
    [
        (
            {"base_url": "ftp://api.example"},
            ValueError,
            "base_url must be an HTTP URL.*a redacted URL",
        ),
        ({"base_url": "https://u:p@api.example"}, ValueError, "base_url must be an HTTP URL"),
        ({"model": ""}, TypeError, 'model must be a non-empty string, got ""'),
        ({"api_key": ""}, TypeError, "api_key must be a non-empty string"),
        ({"id": ""}, TypeError, 'id must be a non-empty string, got ""'),
        ({"request_timeout_ms": 0}, ValueError, "request_timeout_ms must be .*, got 0"),
        ({"request_timeout_ms": float("nan")}, ValueError, "request_timeout_ms must be .*NaN"),
    ],
)
def test_the_options_are_checked_when_the_client_is_made(
    options: dict[str, Any], error: type[Exception], message: str
) -> None:
    with pytest.raises(error, match=f"anthropic_model: .*{message}"):
        anthropic_model(**{"api_key": "fake-key", "model": "m", **options})


def test_the_key_stays_out_of_repr() -> None:
    model = anthropic_model(api_key="fake-secret", model="m")
    assert "fake-secret" not in repr(model)
