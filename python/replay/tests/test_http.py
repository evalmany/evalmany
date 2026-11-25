"""Replay plugs into trialkit's actual model clients, without an SDK or a global patch."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from python.core.tests.support import equals
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ModelMessage,
    ModelRequest,
    run_eval,
)
from trialkit.judge import anthropic_model, openai_model, rubric_judge
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import Cassette, read_cassette, recording_http, replay_http, write_cassette

URL = "https://model.test/v1/chat/completions"
REPLY = b'{"model":"fake","choices":[{"finish_reason":"stop","message":{"content":"billing"}}]}'


@pytest.mark.parametrize("mode", ["record", "auto"])
def test_protocol_record_replay_auto_and_save_share_the_cassette_contract(
    mode: str, tmp_path: Path
) -> None:
    calls: list[HttpRequest] = []
    path = tmp_path / "cassette.json"
    cassette: Cassette = []

    def upstream(request: HttpRequest) -> HttpResponse:
        calls.append(request)
        return HttpResponse(
            200, {"Content-Type": "application/json"}, json.dumps(len(calls)).encode()
        )

    record = recording_http(
        upstream,
        cassette,
        mode=mode,
        save=lambda rows: write_cassette(path, rows),
        match_headers=["x-tenant"],
        redact_query=["key"],
    )
    request = HttpRequest(
        "POST",
        URL + "?key=secret-value",
        {"authorization": "not-stored", "x-tenant": "north"},
        b'{"prompt":"a"}',
    )
    assert [json.loads(record(request).body) for _ in range(3)] == [1, 2, 3]
    assert len(calls) == 3
    text = path.read_text("utf-8")
    assert "secret-value" not in text
    assert "not-stored" not in text
    replay = replay_http(read_cassette(path), match_headers=["x-tenant"], redact_query=["key"])
    assert [json.loads(replay(request).body) for _ in range(3)] == [1, 2, 3]
    assert replay(request).status == 404
    # A new auto wrapper first consumes all the saved replies, with no upstream call.
    auto = recording_http(
        upstream, cassette, mode="auto", match_headers=["x-tenant"], redact_query=["key"]
    )
    assert [json.loads(auto(request).body) for _ in range(3)] == [1, 2, 3]
    assert len(calls) == 3


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
def test_model_clients_record_and_replay_through_public_transport(provider: str) -> None:
    cassette: Cassette = []
    calls: list[HttpRequest] = []

    def upstream(request: HttpRequest) -> HttpResponse:
        calls.append(request)
        body = (
            REPLY
            if provider == "openai"
            else (
                b'{"model":"fake","stop_reason":"end_turn",'
                b'"content":[{"type":"text","text":"billing"}]}'
            )
        )
        return HttpResponse(200, {"content-type": "application/json"}, body)

    factory = openai_model if provider == "openai" else anthropic_model
    request = ModelRequest(messages=[ModelMessage(role="user", content="charged twice")])
    for record in (True, False):
        transport = recording_http(upstream, cassette) if record else replay_http(cassette)
        model = factory(
            base_url="https://model.test/v1" if provider == "openai" else "https://model.test",
            api_key="not-stored",
            model="fake",
            transport=transport,
        )
        assert asyncio.run(model.generate(request)).text == "billing"
    assert len(calls) == 1
    assert "not-stored" not in repr(cassette)


@pytest.mark.parametrize("as_judge", [False, True])
def test_a_model_or_judge_replay_miss_is_an_infrastructure_trial(*, as_judge: bool) -> None:
    model = openai_model(
        base_url="https://model.test/v1",
        api_key="unused",
        model="fake",
        transport=replay_http([], hint="Record local.json again."),
    )

    async def task(value: str) -> str:
        return (
            await model.generate(ModelRequest(messages=[ModelMessage(role="user", content=value)]))
        ).text

    definition = EvalDefinition(
        name="miss",
        dataset=Dataset(cases=[EvalCase("one", "prompt")]),
        task=(lambda _: "answer") if as_judge else task,
        scorers=[rubric_judge(model=model, rubric="Be correct")] if as_judge else [equals],
    )
    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]
    assert trial.outcome == "error"
    assert trial.error is not None
    assert "404" in trial.error.message
    assert "Record local.json again." in trial.error.message


@pytest.mark.parametrize(
    "kwargs",
    [
        {"inner": 3},
        {"save": 3},
        {"mode": "no"},
        {"match_headers": ["authorization"]},
        {"unknown": True},
    ],
)
def test_protocol_options_fail_at_creation(kwargs: dict[str, Any]) -> None:
    options: dict[str, Any] = {"inner": lambda _: HttpResponse(200, {}, b"{}"), **kwargs}
    with pytest.raises(TypeError):
        recording_http(cassette=[], **options)


def test_protocol_stream_fixture_replays_text_bytes() -> None:
    cassette: Cassette = []
    body = "data: 二\n\n".encode()
    record = recording_http(
        lambda _: HttpResponse(200, {"Content-Type": "text/event-stream", "x-id": "omit"}, body),
        cassette,
    )
    request = HttpRequest("GET", URL, {}, b"")
    assert record(request).body == body
    replayed = replay_http(cassette)(request)
    assert replayed.body == body
    assert replayed.headers == {"content-type": "text/event-stream"}


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
@pytest.mark.parametrize("failure", [OSError("full disk"), TypeError("save failed")])
def test_save_failure_is_infrastructure_and_never_retries_a_paid_call(
    provider: str, failure: Exception
) -> None:
    calls: list[HttpRequest] = []
    cassette: Cassette = []

    def upstream(request: HttpRequest) -> HttpResponse:
        calls.append(request)
        return HttpResponse(200, {"content-type": "application/json"}, REPLY)

    def save(rows: Cassette) -> None:
        raise failure

    factory = openai_model if provider == "openai" else anthropic_model
    model = factory(
        api_key="unused",
        model="fake",
        base_url="https://model.test",
        transport=recording_http(upstream, cassette, save=save),
    )
    with pytest.raises(InfrastructureError, match="cannot save cassette") as caught:
        asyncio.run(model.generate(ModelRequest(messages=[])))
    assert caught.value.__cause__ is failure
    assert len(calls) == 1
    assert len(cassette[0]["responses"]) == 1
