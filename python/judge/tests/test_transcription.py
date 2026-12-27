"""OpenAI-compatible transcription wire, metering and offline replay."""

from __future__ import annotations

import asyncio
import json
import threading
from dataclasses import asdict
from email import policy
from email.parser import BytesParser
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Pcm16,
    TokenUsage,
    TranscriptionClient,
    run_eval,
)
from evalmany.judge import openai_compatible
from evalmany.judge.http import HttpRequest, HttpResponse, HttpTransport
from evalmany.replay import Cassette, recording_http, replay_http
from evalmany.scorers.audio import TimedAudioReply, VoiceExchange, response_latency

FIXTURE = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/transcription.json").read_text("utf-8")
)


def pcm() -> Pcm16:
    return Pcm16(pcm=bytes.fromhex(FIXTURE["pcmHex"]), sample_rate_hz=1000, channels=1)


def client(transport: HttpTransport) -> TranscriptionClient:
    return openai_compatible(
        base_url=FIXTURE["baseURL"],
        api_key=FIXTURE["apiKey"],
        models={"transcription": FIXTURE["model"]},
        headers={"x-tenant": "local"},
        transport=transport,
    )["transcription"]


def response(wire: object, *, wire_text: str | None = None) -> HttpResponse:
    text = json.dumps(wire) if wire_text is None else wire_text
    return HttpResponse(200, {"content-type": "application/json"}, text.encode())


def usage_of(row: dict[str, Any]) -> TokenUsage | None:
    usage = row.get("usage")
    if usage is None:
        return None
    return TokenUsage(
        input_tokens=usage.get("inputTokens"),
        output_tokens=usage.get("outputTokens"),
        cost=usage.get("cost"),
    )


@pytest.mark.parametrize("row", FIXTURE["replies"], ids=lambda row: row["id"])
def test_transcription_replies(row: dict[str, Any]) -> None:
    transcription = client(lambda _: response(row.get("wire"), wire_text=row.get("wireText")))
    assert transcription.id == f"openai:{FIXTURE['model']}"
    clip = pcm()
    if "clipMs" in row:
        clip = Pcm16(pcm=bytes(row["clipMs"] * 2), sample_rate_hz=1000, channels=1)
    if "error" in row:
        with pytest.raises(InfrastructureError, match=row["error"]) as failure:
            asyncio.run(transcription.transcribe(clip))
        assert FIXTURE["apiKey"] not in str(failure.value)
        assert getattr(failure.value, "usage", None) == usage_of(row)
        return
    reply = asyncio.run(transcription.transcribe(clip))
    want = row["reply"]
    assert reply.text == want["text"]
    assert reply.usage == usage_of(want)
    assert reply.segments == [
        {"start_ms": part["startMs"], "end_ms": part["endMs"]} for part in want["segments"]
    ]


def test_transcription_replays_exact_audio_without_storing_its_bytes() -> None:
    cassette: Cassette = []
    wire = FIXTURE["replies"][0]["wire"]

    def upstream(request: HttpRequest) -> HttpResponse:
        headers = {key.lower(): value for key, value in request.headers.items()}
        assert headers["content-type"] == f"multipart/form-data; boundary={FIXTURE['boundary']}"
        assert headers["x-tenant"] == "local"
        assert headers["authorization"] == f"Bearer {FIXTURE['apiKey']}"
        message = BytesParser(policy=policy.default).parsebytes(
            f"Content-Type: {headers['content-type']}\r\n\r\n".encode() + request.body
        )
        parts = {
            part.get_param("name", header="content-disposition"): part
            for part in message.iter_parts()
        }
        assert parts["model"].get_payload(decode=True) == FIXTURE["model"].encode()
        assert parts["response_format"].get_payload(decode=True) == b"verbose_json"
        assert parts["timestamp_granularities[]"].get_payload(decode=True) == b"segment"
        assert parts["file"].get_filename() == "clip.wav"
        assert parts["file"].get_payload(decode=True) == bytes.fromhex(FIXTURE["wavHex"])
        return response(wire)

    clip = pcm()
    recorded = asyncio.run(client(recording_http(upstream, cassette)).transcribe(clip))
    assert cassette == [
        {
            "request": {
                "method": "POST",
                "url": f"{FIXTURE['baseURL']}/audio/transcriptions",
                "bodySha256": FIXTURE["bodySha256"],
            },
            "responses": [{"status": 200, "body": wire}],
        }
    ]
    replay = client(replay_http(cassette))
    changed = Pcm16(pcm=b"\0" * 8, channels=1, sample_rate_hz=1000)
    with pytest.raises(InfrastructureError, match="No recording matches"):
        asyncio.run(replay.transcribe(changed))
    assert asdict(asyncio.run(replay.transcribe(clip))) == asdict(recorded)


def test_refusal_uses_the_trial_budget_without_a_latency_verdict() -> None:
    wire = next(
        row["wire"] for row in FIXTURE["replies"] if row["id"] == "metered refusal even with text"
    )
    model = client(lambda _: response(wire))

    def exchanges(id_: str) -> list[VoiceExchange]:
        return [
            VoiceExchange(
                id=id_, caller_speech_end_ms=5, reply=TimedAudioReply(start_ms=10, audio=pcm())
            )
        ]

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="latency",
                dataset=Dataset(cases=[EvalCase(id_, id_) for id_ in ("first", "second")]),
                task=lambda id_: id_,
                scorers=[response_latency(model=model, output=exchanges)],
            ),
            token_budget=7,
        )
    )
    assert [case.outcome for case in result.cases] == ["error", "skip"]
    trial = result.cases[0].trials[0]
    assert (trial.error_class, trial.scores, trial.usage) == (
        "infrastructure",
        (),
        TokenUsage(7, 0),
    )
    assert result.summary.stopped_by == "tokenBudget"


def test_transcription_propagates_cancellation_before_late_transport_completion() -> None:
    async def scenario() -> None:
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = threading.Event()

        def transport(_: HttpRequest) -> HttpResponse:
            loop.call_soon_threadsafe(started.set)
            release.wait()
            return response(FIXTURE["replies"][0]["wire"])

        task = asyncio.create_task(client(transport).transcribe(pcm()))
        try:
            await started.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            release.set()

    asyncio.run(scenario())
