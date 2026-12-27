"""Pin the shared PCM, WAV and detector contracts."""

from __future__ import annotations

import asyncio
import struct
from collections.abc import Awaitable
from typing import Any, cast

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    TokenUsage,
    TranscriptionReply,
    from_transcription_function,
    run_eval,
)
from evalmany.core.internal import MeteredResponseError
from evalmany.core.testing import trial_context
from evalmany.scorers.audio import (
    AudioReply,
    Pcm16,
    Scorer,
    TimedAudioReply,
    VoiceExchange,
    audio_clipping,
    parse_wav,
    response_latency,
)

from .support import read_fixture, score

FIXTURE = read_fixture("audio.json")


def _audio(row: dict[str, Any]) -> Pcm16 | bytes:
    if "wav" in row:
        return bytes.fromhex(FIXTURE["wav"][row["wav"]]["hex"])
    clip = FIXTURE["clips"][row["clip"]]
    pcm = b"".join(
        struct.pack(f"<{clip['channels']}h", *frame) * count for count, frame in clip["runs"]
    )
    return Pcm16(pcm=pcm, sample_rate_hz=clip["sampleRateHz"], channels=clip["channels"])


@pytest.mark.parametrize("row", FIXTURE["wav"], ids=lambda row: row["name"])
def test_wav(row: dict[str, Any]) -> None:
    source = bytes.fromhex("00" + row["hex"] + "00")
    view = memoryview(source)[1:-1]
    if "error" in row:
        with pytest.raises(ValueError, match=row["error"]):
            parse_wav(view)
        return
    decoded = parse_wav(view)
    assert decoded == Pcm16(
        pcm=bytes.fromhex(row["pcmHex"]),
        sample_rate_hz=row["sampleRateHz"],
        channels=row["channels"],
    )
    assert isinstance(decoded.pcm, memoryview)
    assert decoded.pcm.obj is source


def test_clipping() -> None:
    replies = [
        AudioReply(id=row["id"], audio=_audio(row)) for row in FIXTURE["clipping"]["replies"]
    ]
    scorer: Scorer[object, list[AudioReply], object] = audio_clipping()
    assert scorer.version == FIXTURE["clipping"]["version"]
    result = score(scorer, replies)
    assert result.value == 1 / 3
    assert not result.passed
    assert result.reason == "1/3 replies without clipping"
    assert result.data == {
        "eligible": 3,
        "passed": 1,
        "eventCount": 4,
        "events": FIXTURE["clipping"]["events"],
        "minRunFrames": 3,
    }
    other: Scorer[object, tuple[AudioReply, ...], object] = audio_clipping(min_run_frames=4.0)
    assert other.version == "1:minRunFrames=4"
    assert score(other, tuple(replies)).passed


def test_latency_and_silence() -> None:
    exchanges = [
        VoiceExchange(
            id=row["id"],
            caller_speech_end_ms=row["callerSpeechEndMs"],
            reply=TimedAudioReply(
                start_ms=row["startMs"],
                audio=_audio(row),
                speech_segments=[
                    {"start_ms": span["startMs"], "end_ms": span["endMs"]}
                    for span in row["speechSegments"]
                ],
            ),
        )
        for row in FIXTURE["latency"]["exchanges"]
    ]
    scorer: Scorer[object, list[VoiceExchange], object] = response_latency()
    result = score(scorer, exchanges)
    assert scorer.version == FIXTURE["latency"]["version"]
    assert result.value == 0.5
    assert not result.passed
    assert result.reason == "2/4 exchanges within latency limit and not silent"
    assert result.data == {
        "eligible": 4,
        "passed": 2,
        "eventCount": 2,
        "events": FIXTURE["latency"]["events"],
        "maxLatencyMs": 1000,
    }
    other: Scorer[object, list[VoiceExchange], object] = response_latency(max_latency_ms=1001)
    assert other.version == "1:maxLatencyMs=1001"
    assert score(other, exchanges).value == 0.75


def test_latency_uses_the_model_not_signal_onset() -> None:
    audio = Pcm16(pcm=b"\x00\x04" * 2000, sample_rate_hz=1000, channels=1)
    exchanges = [
        VoiceExchange(
            id="reply", caller_speech_end_ms=100, reply=TimedAudioReply(start_ms=200, audio=audio)
        )
    ]
    unknown = score(response_latency(), exchanges)
    assert unknown.value == 0
    assert not unknown.passed
    assert unknown.data is not None
    assert unknown.data["eligible"] == 0
    model = from_transcription_function(
        "local:timings",
        lambda _: TranscriptionReply(
            "not part of the report", [{"start_ms": 1000, "end_ms": 1500}]
        ),
    )
    measured = score(response_latency(model=model), exchanges)
    assert measured.value == 0
    assert not measured.passed
    assert measured.data is not None
    assert measured.data["events"] == [
        {"code": "late-response", "id": "reply", "startMs": 100, "endMs": 1200, "latencyMs": 1100}
    ]


@pytest.mark.parametrize("settles", read_fixture("voice-timing.json")["lateSettlements"])
def test_cancelled_model_cannot_return_or_charge_a_verdict(settles: str) -> None:
    async def scenario() -> None:
        started = asyncio.Event()
        usage = TokenUsage(input_tokens=7)
        calls = 0

        async def transcribe(_clip: Pcm16) -> TranscriptionReply:
            nonlocal calls
            calls += 1
            if calls == 1:
                started.set()
                try:
                    await asyncio.Future[None]()
                except asyncio.CancelledError:
                    if settles == "reject":
                        raise MeteredResponseError("late refusal", usage) from None
            return TranscriptionReply("recognized", [{"start_ms": 0, "end_ms": 1}], usage)

        clip = Pcm16(pcm=bytes(40), sample_rate_hz=1000, channels=1)
        exchanges = [
            VoiceExchange(
                id=id_, caller_speech_end_ms=0, reply=TimedAudioReply(start_ms=1, audio=clip)
            )
            for id_ in ("first", "second")
        ]
        ctx = trial_context()
        scorer: Scorer[object, list[VoiceExchange], object] = response_latency(
            model=from_transcription_function("local:asr", transcribe)
        )

        async def score_trial() -> None:
            pending = scorer.score(EvalCase("case", "call"), exchanges, ctx)
            if isinstance(pending, Awaitable):
                await pending

        task = asyncio.create_task(score_trial())
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert ctx.usage is None
        assert calls == 1

    asyncio.run(scenario())


def test_event_cap_and_later_validation() -> None:
    audio = Pcm16(pcm=b"\xff\x7f" * 3, sample_rate_hz=1000, channels=1)
    replies = [AudioReply(id=f"reply-{i}", audio=audio) for i in range(40)]
    scorer: Scorer[object, list[AudioReply], object] = audio_clipping()
    result = score(scorer, replies)
    assert not result.passed
    assert result.data["eventCount"] == 40
    assert [event["id"] for event in result.data["events"]] == [row["id"] for row in replies[:32]]
    replies.append(replies[0])
    with pytest.raises(ValueError, match="unique"):
        score(scorer, replies)


def test_bad_recording_is_error_but_clipping_fails() -> None:
    def task(wav_kind: str) -> list[AudioReply]:
        wav = b"\x01\x02" if wav_kind == "bad" else bytes.fromhex(FIXTURE["wav"][0]["hex"])
        return [AudioReply(id="r", audio=wav)]

    definition = EvalDefinition(
        name="audio",
        dataset=Dataset(cases=[EvalCase("bad-wav", "bad"), EvalCase("clipped", "clipped")]),
        task=task,
        scorers=[audio_clipping()],
    )
    result = asyncio.run(run_eval(definition))
    assert [case.outcome for case in result.cases] == ["error", "fail"]
    assert not result.cases[0].trials[0].scores
    assert result.cases[1].trials[0].scores[0].version == FIXTURE["clipping"]["version"]


def _wav_of_size(size: int) -> bytes:
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        size - 8,
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        1000,
        2000,
        2,
        16,
        b"data",
        size - 44,
    )
    return header + bytes(size - 44)


def test_wav_of_exactly_8_mib_is_accepted_and_one_byte_more_is_not() -> None:
    limit = 8 * 1024 * 1024
    assert len(parse_wav(_wav_of_size(limit)).pcm) == limit - 44
    with pytest.raises(ValueError, match="WAV: expected 12 bytes to 8 MiB"):
        parse_wav(_wav_of_size(limit + 1))


def _reply_at(rate: int) -> list[AudioReply]:
    return [AudioReply(id="r", audio=Pcm16(pcm=b"\x00\x00", sample_rate_hz=rate, channels=1))]


@pytest.mark.parametrize("rate", [1, 192_000])
def test_sample_rate_limits_are_inclusive(rate: int) -> None:
    assert score(audio_clipping(), _reply_at(rate)).passed


@pytest.mark.parametrize("rate", [0, 192_001])
def test_sample_rate_outside_the_limits_is_refused(rate: int) -> None:
    with pytest.raises(ValueError, match="sample_rate_hz must be an integer from 1 to 192000"):
        score(audio_clipping(), _reply_at(rate))


def test_empty_partial_and_unplaceable_evidence() -> None:
    with pytest.raises(ValueError, match="1 to 1000"):
        score(audio_clipping(), [])
    bad = Pcm16(pcm=b"\x00\x00", sample_rate_hz=1000, channels=2)
    with pytest.raises(ValueError, match="complete frames"):
        score(audio_clipping(), [AudioReply(id="bad", audio=bad)])
    audio = Pcm16(pcm=b"\x00\x00", sample_rate_hz=1000, channels=1)
    exchange = VoiceExchange(
        id="x", caller_speech_end_ms=0, reply=TimedAudioReply(start_ms=2**53 - 1, audio=audio)
    )
    with pytest.raises(ValueError, match="clip end"):
        score(response_latency(), [exchange])


def test_total_bytes_across_clips() -> None:
    pcm = b"\x01" + bytes(4 * 1024 * 1024 - 1)
    audio = Pcm16(pcm=pcm, sample_rate_hz=1000, channels=1)
    exchanges = [
        VoiceExchange(
            id=f"exchange-{i}",
            caller_speech_end_ms=0,
            reply=TimedAudioReply(
                start_ms=0, audio=audio, speech_segments=[{"start_ms": 0, "end_ms": 1}]
            ),
        )
        for i in range(3)
    ]
    assert score(response_latency(), exchanges[:2]).passed
    with pytest.raises(ValueError, match="at most 8 MiB"):
        score(response_latency(), exchanges)


@pytest.mark.parametrize("invalid", [float("nan"), float("inf"), 1.5, -1, 2**53, True])
def test_invalid_limits(invalid: float) -> None:
    with pytest.raises(ValueError, match="min_run_frames"):
        audio_clipping(min_run_frames=invalid)
    with pytest.raises(ValueError, match="max_latency_ms"):
        response_latency(max_latency_ms=invalid)


def test_invalid_factories() -> None:
    with pytest.raises(ValueError, match="min_run_frames"):
        audio_clipping(min_run_frames=0)
    with pytest.raises(TypeError, match="audio_clipping: output must be a function, got 1"):
        audio_clipping(output=cast(Any, 1))
    with pytest.raises(TypeError, match="response_latency: output must be a function, got 1"):
        response_latency(output=cast(Any, 1))
    with pytest.raises(TypeError, match="unexpected keyword argument 'evidence'"):
        cast(Any, audio_clipping)(evidence=1)


def test_clip_id_pickers_score_local_audio_without_recording_it() -> None:
    clips = {"clip-1": _audio({"wav": 0})}

    def replies(clip_id: str) -> list[AudioReply]:
        return [AudioReply(id=clip_id, audio=clips[clip_id])]

    def exchanges(clip_id: str) -> list[VoiceExchange]:
        return [
            VoiceExchange(
                id=clip_id,
                caller_speech_end_ms=0,
                reply=TimedAudioReply(
                    start_ms=1001,
                    audio=clips[clip_id],
                    speech_segments=[
                        {"start_ms": 1001, "end_ms": 1002},
                    ],
                ),
            )
        ]

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="audio from a clip id",
                dataset=Dataset(cases=[EvalCase("r", "clip-1")]),
                task=lambda clip_id: clip_id,
                scorers=[audio_clipping(output=replies), response_latency(output=exchanges)],
            )
        )
    )
    trial = result.cases[0].trials[0]
    assert result.cases[0].outcome == "fail"
    assert [(a.name, a.value) for a in trial.attachments] == [
        ("run", {"input": "clip-1", "output": "clip-1"})
    ]
    scores = {item.name: item for item in trial.scores}
    assert scores["audio-clipping"].data["events"] == [
        {**FIXTURE["clipping"]["events"][-1], "id": "clip-1"}
    ]
    assert scores["response-latency"].data["events"] == [
        {"code": "late-response", "id": "clip-1", "startMs": 0, "endMs": 1001, "latencyMs": 1001}
    ]


def test_invalid_picker_result_does_not_cancel_app_owned_future() -> None:
    async def run() -> None:
        pending: asyncio.Future[list[VoiceExchange]] = asyncio.get_running_loop().create_future()
        valid = [
            VoiceExchange(
                id="reply",
                caller_speech_end_ms=0,
                reply=TimedAudioReply(start_ms=0, audio=_audio({"wav": 0})),
            )
        ]

        result = await run_eval(
            EvalDefinition(
                name="malformed audio output",
                dataset=Dataset(cases=[EvalCase("r", "reply")]),
                task=lambda _: valid,
                scorers=[response_latency(output=lambda _: cast(Any, pending))],
            )
        )
        assert not pending.done()
        pending.set_result([])
        assert await pending == []
        assert result.cases[0].outcome == "error"
        assert result.cases[0].trials[0].error_class == "misuse"
        assert not result.cases[0].trials[0].scores

    asyncio.run(run())
