"""Resolve app-owned speech timings and intersect them with an exchange."""

from __future__ import annotations

import asyncio
from typing import Literal

from trialkit.core import InfrastructureError, TranscriptionClient, TranscriptionReply, TrialContext
from trialkit.core.adapter import misuse
from trialkit.core.internal import (
    MeteredResponseError,
    check_trial_dispatch,
    record_reply_usage,
    speech_segments_of,
)
from trialkit.core.util import describe_value, error_message, trim_text

from ._voice_evidence import _PlacedAudio, _PlacedTurn


def check_speech_model(model: TranscriptionClient | None, name: str) -> None:
    if model is None:
        return
    model_id = getattr(model, "id", None)
    if (
        not isinstance(model_id, str)
        or not trim_text(model_id)
        or not callable(getattr(model, "transcribe", None))
    ):
        raise misuse(
            TypeError(
                f"{name}: model must have a nonblank id and transcribe function, "
                f"got {describe_value(model)}"
            )
        )


def _check_transcription_dispatch(ctx: TrialContext) -> None:
    task = asyncio.current_task()
    if task is not None and task.cancelling():
        raise asyncio.CancelledError
    check_trial_dispatch(ctx)


async def resolve_speech(turn: _PlacedAudio, model: TranscriptionClient, ctx: TrialContext) -> None:
    """Resolve only unknown timings for a placed clip."""
    audio, start, end = turn.audio, turn.start_ms, turn.clip_end_ms
    if turn.speech is not None or audio is None or start is None or end is None:
        return
    subject = model.id
    _check_transcription_dispatch(ctx)
    try:
        reply = await model.transcribe(audio)
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        _check_transcription_dispatch(ctx)
        if isinstance(error, MeteredResponseError):
            record_reply_usage(ctx, error.usage, subject)
        raise InfrastructureError(f"{subject} model call failed: {error_message(error)}") from error
    _check_transcription_dispatch(ctx)

    def invalid(detail: str) -> InfrastructureError:
        return InfrastructureError(f"{subject} reply unreadable: {detail}")

    if not isinstance(reply, TranscriptionReply):
        raise invalid("expected TranscriptionReply")
    record_reply_usage(ctx, reply.usage, subject)
    if not isinstance(reply.text, str):
        raise invalid("text must be a string")
    relative = speech_segments_of(reply.segments, 0, end - start, invalid)
    if start:
        for span in relative:
            span["start_ms"] += start
            span["end_ms"] += start
    turn.speech = relative


def next_caller_index(turns: list[_PlacedTurn], index: int) -> int:
    while index < len(turns) and turns[index].role != "caller":
        index += 1
    return index


async def resolve_exchange_speech(
    turns: list[_PlacedTurn], call_end_ms: int | None, model: TranscriptionClient, ctx: TrialContext
) -> None:
    index = next_caller_index(turns, 0)
    while index < len(turns):
        caller = turns[index]
        next_index = next_caller_index(turns, index + 1)
        until = call_end_ms if next_index == len(turns) else turns[next_index].start_ms
        await resolve_speech(caller, model, ctx)
        from_ms = caller.speech[-1]["end_ms"] if caller.speech else 0
        end_ms = float("inf") if until is None else until
        for reply_index in range(index + 1, next_index):
            reply = turns[reply_index]
            if reply.role == "assistant" and _clip_can_overlap(reply, from_ms, end_ms):
                await resolve_speech(reply, model, ctx)
        index = next_index


def _clip_can_overlap(turn: _PlacedAudio, from_ms: int, until_ms: int | float) -> bool:
    end = turn.clip_end_ms
    return end is None or (from_ms < until_ms and end > from_ms and (turn.start_ms or 0) < until_ms)


ReplySpeech = int | Literal["silent", "unknown", "outside"]


def reply_speech(
    turn: _PlacedAudio, from_ms: int, until_ms: int | float, next_caller_start: int | None
) -> ReplySpeech:
    """Measure speech inside the exchange without discarding known silence."""
    end, speech = turn.clip_end_ms, turn.speech
    if (turn.audio is None and turn.delivery_observed) or (speech is not None and not speech):
        return "silent"
    if not _clip_can_overlap(turn, from_ms, until_ms):
        return "outside"
    if speech is None:
        return "unknown"
    if until_ms <= from_ms:
        return "outside"
    for span in speech:
        if span["start_ms"] >= until_ms:
            break
        if span["end_ms"] > from_ms:
            return max(span["start_ms"], from_ms)
    return (
        "outside"
        if end is None or (next_caller_start is not None and end > next_caller_start)
        else "silent"
    )
