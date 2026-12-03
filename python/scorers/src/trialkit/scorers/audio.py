"""Deterministic checks for recorded PCM16 assistant audio and reply timing."""

from __future__ import annotations

import struct
from collections.abc import Callable
from typing import Literal, TypedDict, TypeVar

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value

from ._audio_pcm import MAX_BYTES, ByteBudget, Pcm16, integer, parse_wav
from ._common import pick
from ._voice_evidence import (
    MAX_SAFE_INTEGER,
    VoiceEvidence,
    VoiceTurn,
    _PlacedTurn,
    id_of,
    placed_clip_end,
    read_voice_evidence,
    record,
    time_of,
)
from ._voice_signal import (
    FrameRange,
    active_tail,
    frame_count,
    held_tone_range,
    inspect_activity,
    loop_range,
)

__all__ = [
    "AudioReply",
    "Pcm16",
    "Scorer",
    "TimedAudioReply",
    "VoiceEvidence",
    "VoiceExchange",
    "VoiceTurn",
    "abrupt_cutoff",
    "audio_clipping",
    "audio_dropout",
    "audio_glitch",
    "audio_integrity",
    "audio_loop",
    "dead_stream",
    "held_tone",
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
_VoiceCode = Literal[
    "dead-stream", "dropout", "held-tone", "abrupt-cutoff", "loop", "clipping", "silent-reply"
]
_VoicePicker = Callable[[_Output], VoiceEvidence]
_Activity = tuple[int | None, FrameRange | None]
_Event = dict[str, int | str]
_Observe = Callable[[dict[str, object], str, ByteBudget, list[_Event]], int]
_MAX_EVENTS = 32
_DEFAULT_MIN_RUN_FRAMES = 3
_SAMPLE = struct.Struct("<h")
_FRAME = (struct.Struct("<H"), struct.Struct("<I"))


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
        entry = record(next(entries, None), "observation")
        id_ = id_of(dict.get(entry, "id"), ids)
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
    min_run_frames: float = _DEFAULT_MIN_RUN_FRAMES,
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
    limit = _limit_of(name, "max_latency_ms", max_latency_ms, 0, MAX_SAFE_INTEGER)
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
    caller_end = time_of("caller_speech_end_ms", dict.get(entry, "caller_speech_end_ms"))
    reply = record(dict.get(entry, "reply"), "reply")
    start = time_of("reply.start_ms", dict.get(reply, "start_ms"))
    clip = budget.decode(dict.get(reply, "audio"))
    frame_format = _FRAME[clip.channels - 1]
    rate = clip.sample_rate_hz
    clip_end = placed_clip_end(start, clip)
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


def _barge_in_or_resumption(following: _PlacedTurn | None, clip_end_ms: int) -> bool:
    if following is None or following.start_ms is None:
        return False
    gap = following.start_ms - clip_end_ms
    if following.role == "caller":
        return gap <= 0
    clip = following.audio
    if clip is None or gap > 500:
        return False
    onset, _ = inspect_activity(clip, seek_dropout=False)
    return onset is not None and 0 <= gap + onset * 1000 // clip.sample_rate_hz <= 500


def _cutoff_may_be_unexpected(
    turn: _PlacedTurn, following: _PlacedTurn | None, ending: str
) -> bool | None:
    if turn.interrupted:
        return False
    clip_end_ms = turn.clip_end_ms
    end_ms = turn.end_ms
    ended = following is None and ending != "unknown"
    unexpected = ended and ending == "unexpected"
    if clip_end_ms is None or end_ms is None:
        return unexpected if ended else None
    return (unexpected or end_ms - clip_end_ms >= 40) and not _barge_in_or_resumption(
        following, clip_end_ms
    )


def _find_voice_signal(
    code: _VoiceCode, clip: Pcm16, activity: _Activity | None, *, cutoff: bool | None
) -> tuple[FrameRange, int | None] | None:
    if code == "held-tone":
        return held_tone_range(clip)
    span: FrameRange | None = None
    if code == "dead-stream":
        if not any(clip.pcm):
            span = 0, frame_count(clip)
    elif code == "dropout" and activity is not None:
        span = activity[1]
    elif code == "abrupt-cutoff" and cutoff:
        span = active_tail(clip)
    elif code == "loop":
        span = loop_range(clip)
    elif code == "silent-reply" and activity is not None and activity[0] is None:
        span = 0, frame_count(clip)
    return (span, None) if span is not None else None


def _record_undelivered(turn: _PlacedTurn, events: list[_Event]) -> int:
    if len(events) < _MAX_EVENTS:
        event: _Event = {"code": "silent-reply", "id": turn.id}
        if turn.start_ms is not None:
            event["startMs"] = turn.start_ms
        if turn.end_ms is not None:
            event["endMs"] = turn.end_ms
        events.append(event)
    return 1


def _observe_voice(
    code: _VoiceCode,
    turn: _PlacedTurn,
    activity: _Activity | None,
    events: list[_Event],
    *,
    cutoff: bool | None,
) -> int | None:
    clip = turn.audio
    if clip is None:
        if code == "silent-reply" and turn.delivery_observed:
            return _record_undelivered(turn, events)
        return None
    if code == "clipping":
        return _clipping(clip, turn.id, _DEFAULT_MIN_RUN_FRAMES, events)
    if code == "abrupt-cutoff" and cutoff is None:
        return None
    finding = _find_voice_signal(code, clip, activity, cutoff=cutoff)
    if finding is None:
        return 0
    span, channel = finding
    if len(events) < _MAX_EVENTS:
        event: _Event = {
            "code": code,
            "id": turn.id,
            "startFrame": span[0],
            "endFrame": span[1],
            "sampleRateHz": clip.sample_rate_hz,
        }
        if channel is not None:
            event["channel"] = channel
        events.append(event)
    return 1


def _score_voice(value: object, default_name: str, codes: tuple[_VoiceCode, ...]) -> ScoreValue:
    timeline = read_voice_evidence(value)
    turns = timeline.turns
    events: list[_Event] = []
    component_eligible = dict.fromkeys(codes, 0)
    eligible = passed = event_count = next_index = 0
    seek_dropout = "dropout" in codes
    check_activity = seek_dropout or "silent-reply" in codes
    check_cutoff = "abrupt-cutoff" in codes
    for index, turn in enumerate(turns):
        if turn.role != "assistant":
            continue
        next_index = max(next_index, index + 1)
        while next_index < len(turns) and turns[next_index].role == "system":
            next_index += 1
        following = turns[next_index] if next_index < len(turns) else None
        activity = (
            inspect_activity(turn.audio, seek_dropout=seek_dropout)
            if check_activity and turn.audio is not None
            else None
        )
        cutoff = (
            _cutoff_may_be_unexpected(turn, following, timeline.call_end_reason)
            if check_cutoff and turn.audio is not None
            else None
        )
        count: int | None = None
        for code in codes:
            observed = _observe_voice(code, turn, activity, events, cutoff=cutoff)
            if observed is None:
                continue
            component_eligible[code] += 1
            count = (count or 0) + observed
        if count is None:
            continue
        eligible += 1
        if count == 0:
            passed += 1
        event_count += count
    return ScoreValue(
        passed / eligible if eligible else 0,
        eligible > 0 and passed == eligible,
        f"{passed}/{eligible} replies clear of {default_name}",
        {
            "eligible": eligible,
            "passed": passed,
            "componentEligible": component_eligible,
            "eventCount": event_count,
            "events": events,
        },
    )


def _voice_scorer(
    output: _VoicePicker[_Output] | None,
    name: str,
    default_name: str,
    codes: tuple[_VoiceCode, ...],
) -> Scorer[object, _Output, object]:
    _check_options(default_name, output, name)

    @scorer(name=name, version="1")
    def check(_case: EvalCase[object, object], raw: _Output, _ctx: TrialContext) -> ScoreValue:
        return _score_voice(pick(raw, output), default_name, codes)

    return check


def dead_stream(
    *, output: _VoicePicker[_Output] | None = None, name: str = "dead-stream"
) -> Scorer[object, _Output, object]:
    """Find an assistant clip with only zero PCM samples."""
    return _voice_scorer(output, name, "dead-stream", ("dead-stream",))


def audio_dropout(
    *, output: _VoicePicker[_Output] | None = None, name: str = "audio-dropout"
) -> Scorer[object, _Output, object]:
    """Find an internal digital gap between sustained active windows."""
    return _voice_scorer(output, name, "audio-dropout", ("dropout",))


def held_tone(
    *, output: _VoicePicker[_Output] | None = None, name: str = "held-tone"
) -> Scorer[object, _Output, object]:
    """Find a held periodic waveform on one channel."""
    return _voice_scorer(output, name, "held-tone", ("held-tone",))


def abrupt_cutoff(
    *, output: _VoicePicker[_Output] | None = None, name: str = "abrupt-cutoff"
) -> Scorer[object, _Output, object]:
    """Find an active clip edge with placement or call-end evidence of a cut-off."""
    return _voice_scorer(output, name, "abrupt-cutoff", ("abrupt-cutoff",))


def audio_loop(
    *, output: _VoicePicker[_Output] | None = None, name: str = "audio-loop"
) -> Scorer[object, _Output, object]:
    """Find three adjacent copies of a modulated PCM segment."""
    return _voice_scorer(output, name, "audio-loop", ("loop",))


def audio_glitch(
    *, output: _VoicePicker[_Output] | None = None, name: str = "audio-glitch"
) -> Scorer[object, _Output, object]:
    """Score the share of eligible replies without a glitch."""
    return _voice_scorer(
        output, name, "audio-glitch", ("held-tone", "dead-stream", "abrupt-cutoff", "clipping")
    )


def audio_integrity(
    *, output: _VoicePicker[_Output] | None = None, name: str = "audio-integrity"
) -> Scorer[object, _Output, object]:
    """Score the share of eligible replies without a delivery defect."""
    return _voice_scorer(
        output,
        name,
        "audio-integrity",
        ("abrupt-cutoff", "loop", "dropout", "clipping", "silent-reply"),
    )
