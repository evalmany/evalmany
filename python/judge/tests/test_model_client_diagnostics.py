from __future__ import annotations

import asyncio
import json
from collections.abc import Callable, Coroutine
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    DecisionRequest,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ModelRequest,
    Pcm16,
    TokenUsage,
    run_eval,
)
from evalmany.judge import (
    anthropic_model,
    openai_compatible,
    openai_decisions,
    openai_model,
    typesafe_decisions,
)
from evalmany.judge.embedding import embedding_similarity, openai_embedding
from evalmany.judge.http import HttpRequest, HttpResponse
from evalmany.judge.vision import VisionRequest

_FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/model-client-diagnostics.json").read_text(
        encoding="utf-8"
    )
)
_KEY = _FIXTURE["apiKey"]
_URL = _FIXTURE["baseURL"]
_DETAIL = _FIXTURE["detail"]
_URLS = _FIXTURE["urls"]
_DIAGNOSTIC = " ".join([_DETAIL, *_FIXTURE["spellings"], *(row["value"] for row in _URLS)])
_FORBIDDEN = [*_FIXTURE["spellings"], *(secret for row in _URLS for secret in row["hides"])]
_CHAT = ModelRequest(messages=[])
_VISION = VisionRequest(system="system", parts=[], json_schema={"name": "reply", "schema": {}})
_DECISIONS = DecisionRequest(state={}, questions=[])


def _clean(error: BaseException, text: str) -> None:
    assert text in str(error)
    pending = [error]
    seen: set[BaseException] = set()
    while pending:
        cause = pending.pop()
        if cause in seen:
            continue
        seen.add(cause)
        message, representation = str(cause), repr(cause)
        assert not any(secret in message or secret in representation for secret in _FORBIDDEN)
        shown_context = None if cause.__suppress_context__ else cause.__context__
        pending.extend(item for item in (cause.__cause__, shown_context) if item is not None)


def _rejected_status(_: HttpRequest) -> HttpResponse:
    body = {"error": {"type": "invalid_key", "message": _DIAGNOSTIC}}
    return HttpResponse(401, {}, json.dumps(body).encode())


def test_redacts_status_diagnostics_in_every_credential_aware_port() -> None:
    options = {"api_key": _KEY, "base_url": _URL, "model": "m", "transport": _rejected_status}
    ports = openai_compatible(
        api_key=_KEY,
        base_url=_URL,
        transport=_rejected_status,
        models={
            "text": "m",
            "vision": "m",
            "decisions": "m",
            "embedding": "m",
            "transcription": "m",
        },
    )
    for invoke in (
        lambda: ports["model"].generate(_CHAT),
        lambda: ports["vision"].generate(_VISION),
        lambda: ports["embedding"].embed(["text"]),
        lambda: ports["transcription"].transcribe(
            Pcm16(pcm=bytes(32), sample_rate_hz=16_000, channels=1)
        ),
        lambda: ports["decisions"].decide(_DECISIONS),
        lambda: openai_model(**options).generate(_CHAT),
        lambda: openai_model(**options, api="responses").generate(_CHAT),
        lambda: anthropic_model(**options).generate(_CHAT),
        lambda: openai_embedding(**options).embed(["text"]),
        lambda: openai_decisions(**options).decide(_DECISIONS),
        lambda: typesafe_decisions(**options).decide(_DECISIONS),
    ):
        with pytest.raises(InfrastructureError) as caught:
            asyncio.run(invoke())
        _clean(caught.value, f"HTTP 401 invalid_key: {_DETAIL}")


@pytest.mark.parametrize("where", ["envelope", "choice"])
def test_redacts_a_metered_chat_error_on_the_envelope_or_the_choice(where: str) -> None:
    def send(_: HttpRequest) -> HttpResponse:
        problem = {"type": _KEY, "code": "blocked", "message": _DIAGNOSTIC}
        body: dict[str, Any] = {"usage": {"prompt_tokens": 7}}
        if where == "envelope":
            body["error"] = problem
        else:
            body["choices"] = [{"error": problem, "finish_reason": "stop"}]
        return HttpResponse(200, {}, json.dumps(body).encode())

    ports = openai_compatible(
        api_key=_KEY,
        base_url=_URL,
        transport=send,
        models={"text": "m", "vision": "m"},
    )
    calls: list[Callable[[], Coroutine[Any, Any, object]]] = [
        lambda: ports["model"].generate(_CHAT),
        lambda: ports["vision"].generate(_VISION),
    ]
    for invoke in calls:
        with pytest.raises(InfrastructureError) as caught:
            asyncio.run(invoke())
        assert getattr(caught.value, "usage", None) == TokenUsage(input_tokens=7)
        _clean(caught.value, f"blocked: {_DETAIL}")


@pytest.mark.parametrize("failure_type", [ValueError, InfrastructureError])
def test_redacts_a_transport_exception_and_its_chain(failure_type: type[Exception]) -> None:
    cause = ValueError(_DIAGNOSTIC)
    failure = failure_type(_DIAGNOSTIC)

    def send(_: HttpRequest) -> HttpResponse:
        raise failure from cause

    model = openai_embedding(api_key=_KEY, base_url=_URL, model="m", transport=send)
    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(model.embed(["text"]))
    _clean(caught.value, _DETAIL)
    assert caught.value is not failure
    assert caught.value.__cause__ is not failure


@pytest.mark.parametrize("row", _URLS, ids=["userinfo-and-query", "malformed"])
@pytest.mark.parametrize(
    "make", [openai_model, anthropic_model, openai_decisions, typesafe_decisions]
)
def test_does_not_print_a_rejected_standalone_endpoint(
    row: dict[str, Any], make: Callable[..., Any]
) -> None:
    with pytest.raises(ValueError, match="base_url") as caught:
        make(api_key=_KEY, base_url=row["value"], model="m")
    _clean(caught.value, "a redacted URL")


@pytest.mark.parametrize("url", _FIXTURE["delimiters"])
def test_rejects_empty_url_components(url: str) -> None:
    with pytest.raises(TypeError, match=r"base_url.*a redacted URL"):
        openai_compatible(api_key=_KEY, base_url=url, models={"decisions": "m"})
    for make in (openai_decisions, typesafe_decisions):
        with pytest.raises(ValueError, match=r"base_url.*a redacted URL"):
            make(api_key=_KEY, base_url=url, model="m")


def test_records_the_redacted_http_error_on_the_embedding_trial() -> None:
    model = openai_embedding(api_key=_KEY, base_url=_URL, model="m", transport=_rejected_status)
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="embedding provider error",
                dataset=Dataset(cases=[EvalCase("case", "input", "expected")]),
                task=lambda _: "actual",
                scorers=[embedding_similarity(model=model, threshold=0.5)],
            )
        )
    )
    trial = run.cases[0].trials[0]
    assert trial.outcome == "error"
    assert trial.error_class == "infrastructure"
    assert trial.error is not None
    assert _DETAIL in trial.error.message
    assert not any(secret in repr(trial.error) for secret in _FORBIDDEN)
