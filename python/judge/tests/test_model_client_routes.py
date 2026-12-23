from __future__ import annotations

import asyncio
import json
from collections.abc import Coroutine
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import DecisionRequest, InfrastructureError, ModelRequest, Pcm16
from trialkit.judge import (
    anthropic_model,
    openai_compatible,
    openai_decisions,
    openai_model,
    typesafe_decisions,
)
from trialkit.judge.embedding import openai_embedding
from trialkit.judge.http import HttpRequest, HttpResponse, HttpTransport
from trialkit.judge.vision import VisionRequest

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/model-client-routes.json").read_text(
        encoding="utf-8"
    )
)


def _invoke(client: str, base_url: str | None, send: HttpTransport) -> Coroutine[Any, Any, Any]:
    options: dict[str, Any] = {"api_key": "test-secret", "model": "m", "transport": send}
    if base_url is not None:
        options["base_url"] = base_url
    chat = ModelRequest(messages=[])
    decision = DecisionRequest(state={}, questions=[])
    if client == "openai-decisions":
        return openai_decisions(**options).decide(decision)
    if client == "typesafe-decisions":
        return typesafe_decisions(**options).decide(decision)
    if client == "anthropic":
        return anthropic_model(**options).generate(chat)
    if client in ("openai-chat", "openai-responses"):
        return openai_model(
            **options, api="responses" if client == "openai-responses" else "chat"
        ).generate(chat)
    if client == "openai-embedding":
        return openai_embedding(**options).embed(["text"])
    assert base_url is not None
    return _invoke_compatible(client, base_url, send)


def _invoke_compatible(client: str, base_url: str, send: HttpTransport) -> Coroutine[Any, Any, Any]:
    ports = openai_compatible(
        api_key="test-secret",
        transport=send,
        base_url=base_url,
        models={
            "text": "m",
            "vision": "m",
            "decisions": "m",
            "embedding": "m",
            "transcription": "m",
        },
    )
    if client == "compatible-text":
        return ports["model"].generate(ModelRequest(messages=[]))
    if client == "compatible-vision":
        return ports["vision"].generate(
            VisionRequest(system="system", parts=[], json_schema={"name": "reply", "schema": {}})
        )
    if client == "compatible-decisions":
        return ports["decisions"].decide(DecisionRequest(state={}, questions=[]))
    if client == "compatible-embedding":
        return ports["embedding"].embed(["text"])
    assert client == "compatible-transcription"
    return ports["transcription"].transcribe(Pcm16(pcm=bytes(32), sample_rate_hz=16000, channels=1))


def _responses(route: dict[str, Any]) -> list[dict[str, Any]]:
    cases: list[dict[str, Any]] = FIXTURE["responses"]
    if "defaultBase" in route:
        return [*cases, {"expectedBase": route["defaultBase"], "status": 404, "hint": False}]
    return cases


@pytest.mark.parametrize(
    ("route", "row"),
    [
        pytest.param(
            route, row, id=f"{route['client']}-{row.get('baseURL', 'default')}-{row['status']}"
        )
        for route in FIXTURE["routes"]
        for row in _responses(route)
    ],
)
def test_complete_base_url_and_final_status_hint(
    route: dict[str, Any], row: dict[str, Any]
) -> None:
    sent: list[str] = []

    def send(request: HttpRequest) -> HttpResponse:
        sent.append(request.url)
        body = json.dumps({"error": {"message": FIXTURE["detail"]}}).encode()
        return HttpResponse(row["status"], {}, body)

    with pytest.raises(InfrastructureError, match=rf"HTTP {row['status']}\b") as caught:
        asyncio.run(_invoke(route["client"], row.get("baseURL"), send))
    assert sent == [row["expectedBase"] + route["path"]]
    message = str(caught.value)
    assert FIXTURE["detail"] in message
    assert row["expectedBase"] not in message
    assert (FIXTURE["hint"] in message) == row["hint"]
