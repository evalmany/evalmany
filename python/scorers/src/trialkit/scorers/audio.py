"""Deterministic checks for recorded PCM16 assistant audio and reply timing."""

from __future__ import annotations

import re
import struct
from collections.abc import Callable
from typing import TypedDict, TypeVar

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value

from ._audio_pcm import MAX_BYTES, ByteBudget, Pcm16, integer, parse_wav
from ._common import pick

__all__ = [
    "AudioReply",
    "Pcm16",
    "Scorer",
    "TimedAudioReply",
    "VoiceExchange",
    "audio_clipping",
    "parse_wav",
    "response_latency",
]


class AudioReply(TypedDict):
    """An assistant clip selected for clipping. Bare bytes are a WAV container."""

    id: str
    audio: Pcm16 | bytes | memoryview


class TimedAudioReply(TypedDict):
    """An assistant clip placed on a call-relative millisecond clock."""

    start_ms: int
    audio: Pcm16 | bytes | memoryview


class VoiceExchange(TypedDict):
    """A caller endpoint and a placed assistant clip on the same clock."""

    id: str
    caller_speech_end_ms: int
    reply: TimedAudioReply


_Output = TypeVar("_Output")
_Event = dict[str, int | str]
_Observe = Callable[[dict[str, object], str, ByteBudget, list[_Event]], int]
_MAX_EVENTS = 32
_MAX_SAFE_INTEGER = 2**53 - 1
_ID = re.compile(r"[!-~]{1,64}")
_SAMPLE = struct.Struct("<h")
_FRAME = (struct.Struct("<H"), struct.Struct("<I"))


def _record(value: object, field: str) -> dict[str, object]:
    if not isinstance(value, dict):
        raise misuse(ValueError(f"audio: {field} must be a dict"))
    return value


def _check_options(factory: str, output: object, name: object) -> None:
    if output is not None and not callable(output):
        raise TypeError(f"{factory}: output must be a function, got {describe_value(output)}")
    if not isinstance(name, str) or not name:
        raise TypeError(f"{factory}: name must be a non-empty string, got {describe_value(name)}")


def _limit_of(name: str, field: str, value: object, minimum: int, maximum: int) -> int:
    result = integer(value, minimum, maximum)
    if result is None:
        raise ValueError(
            f"{name}: {field} must be an integer from {minimum} to {maximum}, "
            f"got {describe_value(value)}"
        )
    return result


def _time_of(field: str, value: object) -> int:
    result = integer(value, 0, _MAX_SAFE_INTEGER)
    if result is None:
        raise misuse(
            ValueError(
                f"audio: {field} must be a non-negative safe integer in milliseconds, "
                f"got {describe_value(value)}"
            )
        )
    return result


def _score_audio(
    evidence: object, limit: dict[str, int], reason_suffix: str, observe: _Observe
) -> ScoreValue:
    if isinstance(evidence, list):
        eligible = list.__len__(evidence)
        entries = list.__iter__(evidence)
    elif isinstance(evidence, tuple):
        eligible = tuple.__len__(evidence)
        entries = tuple.__iter__(evidence)
    else:
        raise misuse(ValueError("audio: evidence must contain 1 to 1000 observations"))
    if not 1 <= eligible <= 1000:
        raise misuse(ValueError("audio: evidence must contain 1 to 1000 observations"))

    ids: set[str] = set()
    events: list[_Event] = []
    budget = ByteBudget()
    event_count = 0
    passed = 0
    for _ in range(eligible):
        entry = _record(next(entries, None), "observation")
        id_ = dict.get(entry, "id")
        if not isinstance(id_, str) or not _ID.fullmatch(id_) or id_ in ids:
            raise misuse(
                ValueError(
                    "audio: evidence ids must be unique and contain "
                    "1 to 64 printable ASCII characters without spaces"
                )
            )
        ids.add(id_)
        count = observe(entry, id_, budget, events)
        if count == 0:
            passed += 1
        event_count += count
    return ScoreValue(
        passed / eligible,
        passed == eligible,
        f"{passed}/{eligible} {reason_suffix}",
        {
            **limit,
            "eligible": eligible,
            "passed": passed,
            "eventCount": event_count,
            "events": events,
        },
    )


def audio_clipping(
    *,
    output: Callable[[_Output], list[AudioReply] | tuple[AudioReply, ...]] | None = None,
    min_run_frames: float = 3,
    name: str = "audio-clipping",
) -> Scorer[object, _Output, object]:
    """Fail an assistant reply with a consecutive run at either PCM16 rail."""
    _check_options("audio-clipping", output, name)
    limit = _limit_of(name, "min_run_frames", min_run_frames, 1, MAX_BYTES // 2)
    settings = {"minRunFrames": limit}

    def observe(
        entry: dict[str, object], id_: str, budget: ByteBudget, events: list[_Event]
    ) -> int:
        return _clipping(budget.decode(dict.get(entry, "audio")), id_, limit, events)

    @scorer(name=name, version=f"1:minRunFrames={limit}")
    def check(_case: EvalCase[object, object], raw: _Output, _ctx: TrialContext) -> ScoreValue:
        return _score_audio(pick(raw, output), settings, "replies without clipping", observe)

    return check


def _clipping(clip: Pcm16, id_: str, min_run_frames: int, events: list[_Event]) -> int:
    stride = clip.channels * 2
    frames = len(clip.pcm) // stride
    count = 0
    unpack = _SAMPLE.unpack_from
    for channel in range(clip.channels):
        rail = 0
        start = 0
        offset = channel * 2
        for frame in range(frames + 1):
            sample = 0 if frame == frames else unpack(clip.pcm, offset)[0]
            offset += stride
            active_rail = sample if sample in (-32768, 32767) else 0
            if active_rail == rail:
                continue
            if rail and frame - start >= min_run_frames:
                count += 1
                if len(events) < _MAX_EVENTS:
                    events.append(
                        {
                            "code": "clipping",
                            "id": id_,
                            "channel": channel,
                            "rail": rail,
                            "startFrame": start,
                            "endFrame": frame,
                            "sampleRateHz": clip.sample_rate_hz,
                        }
                    )
            rail = active_rail
            start = frame
    return count


def response_latency(
    *,
    output: Callable[[_Output], list[VoiceExchange] | tuple[VoiceExchange, ...]] | None = None,
    max_latency_ms: float = 1000,
    name: str = "response-latency",
) -> Scorer[object, _Output, object]:
    """Fail a late or wholly digitally silent reply on a caller-supplied clock."""
    _check_options("response-latency", output, name)
    limit = _limit_of(name, "max_latency_ms", max_latency_ms, 0, _MAX_SAFE_INTEGER)
    settings = {"maxLatencyMs": limit}

    def observe(
        entry: dict[str, object], id_: str, budget: ByteBudget, events: list[_Event]
    ) -> int:
        return _latency(entry, id_, budget, limit, events)

    @scorer(name=name, version=f"1:maxLatencyMs={limit}")
    def check(_case: EvalCase[object, object], raw: _Output, _ctx: TrialContext) -> ScoreValue:
        return _score_audio(
            pick(raw, output), settings, "exchanges within latency limit and not silent", observe
        )

    return check


def _latency(
    entry: dict[str, object],
    id_: str,
    budget: ByteBudget,
    max_latency_ms: int,
    events: list[_Event],
) -> int:
    caller_end = _time_of("caller_speech_end_ms", dict.get(entry, "caller_speech_end_ms"))
    reply = _record(dict.get(entry, "reply"), "reply")
    start = _time_of("reply.start_ms", dict.get(reply, "start_ms"))
    clip = budget.decode(dict.get(reply, "audio"))
    frame_format = _FRAME[clip.channels - 1]
    rate = clip.sample_rate_hz
    frames = len(clip.pcm) // frame_format.size
    clip_end = _time_of("clip end", start + (frames * 1000 + rate - 1) // rate)
    for frame, (sample_bits,) in enumerate(frame_format.iter_unpack(clip.pcm)):
        if not sample_bits:
            continue
        onset = start + frame * 1000 // rate
        latency_ms = onset - caller_end
        if latency_ms <= max_latency_ms:
            return 0
        if len(events) < _MAX_EVENTS:
            events.append(
                {
                    "code": "late-response",
                    "id": id_,
                    "startMs": caller_end,
                    "endMs": onset,
                    "latencyMs": latency_ms,
                }
            )
        return 1
    if len(events) < _MAX_EVENTS:
        events.append({"code": "silent-reply", "id": id_, "startMs": start, "endMs": clip_end})
    return 1
