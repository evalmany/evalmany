"""Deterministic checks for recorded PCM16 assistant audio and reply timing."""

from __future__ import annotations

import struct
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Literal, TypedDict, TypeVar

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext, scorer
from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value

from ._audio_pcm import MAX_BYTES, ByteBudget, Pcm16, integer, parse_wav
from ._common import pick
from ._voice_evidence import (
    MAX_SAFE_INTEGER,
    CallClock,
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
    active_onset_frame,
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
    "agent_responsiveness",
    "audio_clipping",
    "audio_dropout",
    "audio_glitch",
    "audio_integrity",
    "audio_loop",
    "dead_stream",
    "held_tone",
    "parse_wav",
    "response_latency",
    "voice_reliability",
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
_ExchangeCode = Literal["missing-answer", "unexpected-call-end", "reprompt"]
_VoiceUnit = Literal["replies", "exchanges"]
_EXCHANGE_CODES: tuple[_ExchangeCode, ...] = ("missing-answer", "unexpected-call-end", "reprompt")
_INTEGRITY_CODES: tuple[_VoiceCode, ...] = (
    "abrupt-cutoff",
    "loop",
    "dropout",
    "clipping",
    "silent-reply",
)
_VoicePicker = Callable[[_Output], VoiceEvidence]


@dataclass(slots=True)
class _Activity:
    onset: int | None
    dropout: FrameRange | None = None
    frame_range: FrameRange | None = None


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
        span = (
            activity.dropout
            if activity.frame_range is None
            else inspect_activity(clip, seek_dropout=True)[1]
        )
    elif code == "abrupt-cutoff" and cutoff:
        span = active_tail(clip)
    elif code == "loop":
        span = loop_range(clip)
    return (span, None) if span is not None else None


def _record_silent_reply(turn: _PlacedTurn, events: list[_Event], span: FrameRange | None) -> int:
    if len(events) >= _MAX_EVENTS:
        return 1
    event: _Event = {"code": "silent-reply", "id": turn.id}
    clip = turn.audio
    if clip is not None:
        start, end = (0, frame_count(clip)) if span is None else span
        event.update(startFrame=start, endFrame=end, sampleRateHz=clip.sample_rate_hz)
    else:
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
    if code == "silent-reply":
        if not turn.delivery_observed:
            return None
        silent = clip is None or (activity is not None and activity.onset is None)
        span = activity.frame_range if activity is not None else None
        return _record_silent_reply(turn, events, span) if silent else 0
    if clip is None or (code == "abrupt-cutoff" and cutoff is None):
        return None
    if code == "clipping":
        return _clipping(clip, turn.id, _DEFAULT_MIN_RUN_FRAMES, events)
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


@dataclass(slots=True)
class _VoiceScoreState:
    codes: tuple[_VoiceCode, ...]
    ending: str
    component_eligible: dict[str, int]
    seek_dropout: bool
    check_activity: bool
    check_cutoff: bool
    events: list[_Event] = field(default_factory=list)
    measured: set[_VoiceCode | _ExchangeCode] = field(default_factory=set)
    eligible: int = 0
    passed: int = 0
    event_count: int = 0

    def finish_unit(self, count: int) -> None:
        self.eligible += 1
        if count == 0:
            self.passed += 1
        self.event_count += count
        for code in self.measured:
            self.component_eligible[code] += 1
        self.measured.clear()


def _reply_activity(turn: _PlacedTurn, state: _VoiceScoreState) -> _Activity | None:
    if state.check_activity and turn.audio is not None:
        onset, dropout = inspect_activity(turn.audio, seek_dropout=state.seek_dropout)
        return _Activity(onset, dropout)
    return None


def _score_reply(
    turn: _PlacedTurn,
    following: _PlacedTurn | None,
    state: _VoiceScoreState,
    activity: _Activity | None,
) -> int | None:
    cutoff = (
        _cutoff_may_be_unexpected(turn, following, state.ending)
        if state.check_cutoff and turn.audio is not None
        else None
    )
    count: int | None = None
    for code in state.codes:
        observed = _observe_voice(code, turn, activity, state.events, cutoff=cutoff)
        if observed is not None:
            state.measured.add(code)
            count = (count or 0) + observed
    return count


def _next_speaker(turns: list[_PlacedTurn], index: int) -> int:
    while index < len(turns) and turns[index].role == "system":
        index += 1
    return index


def _record_exchange_event(
    events: list[_Event],
    code: _ExchangeCode,
    caller: _PlacedTurn,
    end_ms: int | None = None,
    repeated_by: str | None = None,
) -> int:
    if len(events) < _MAX_EVENTS:
        event: _Event = {"code": code, "id": caller.id}
        if end_ms is not None and caller.end_ms is not None:
            event["startMs"] = caller.end_ms
            event["endMs"] = end_ms
        if repeated_by is not None:
            event["repeatedBy"] = repeated_by
        events.append(event)
    return 1


def _observe_reprompt(caller: _PlacedTurn, following: _PlacedTurn | None, gap: int) -> bool | None:
    key = caller.reprompt_key
    next_key = following.reprompt_key if following is not None else None
    if not 0 <= gap <= 5000 or key is None or next_key is None:
        return None
    return key == next_key


def _exchange_activity(
    turn: _PlacedTurn, from_ms: int | None, until: int | None, state: _VoiceScoreState
) -> _Activity | None:
    clip, placed = turn.audio, turn.start_ms
    if clip is None or placed is None:
        return _reply_activity(turn, state)
    frames = frame_count(clip)
    rate = clip.sample_rate_hz
    start = 0 if from_ms is None else max(0, -((placed - from_ms) * rate // 1000))
    end = frames if until is None else min(frames, -((placed - until) * rate // 1000))
    if start >= end:
        return None
    if start == 0 and end == frames:
        return _reply_activity(turn, state)
    return _Activity(active_onset_frame(clip, start, end), frame_range=(start, end))


def _wait_through_reply(turn: _PlacedTurn, onset: int | None, stop: int | None) -> int | None:
    clip, start = turn.audio, turn.start_ms
    if stop is None or (start is not None and start >= stop):
        return stop
    if not turn.delivery_observed:
        return None
    if onset is None or clip is None:
        return stop
    if start is None:
        return None
    return min(stop, start + onset * 1000 // clip.sample_rate_hz)


def _measured_reply(turn: _PlacedTurn, activity: _Activity | None, next_start: int | None) -> bool:
    if turn.audio is None:
        return turn.delivery_observed
    return activity is not None and (
        activity.onset is not None or next_start is None or next_start >= (turn.clip_end_ms or 0)
    )


def _observe_wait(
    caller: _PlacedTurn, stop: int | None, clock: CallClock, events: list[_Event]
) -> int | None:
    start = caller.end_ms
    if start is None or stop is None or stop < start:
        return None
    if clock.idle_ms(start, stop) > 1000:
        return _record_exchange_event(events, "missing-answer", caller, stop)
    return 0


def _observe_exchange(
    caller: _PlacedTurn,
    following: _PlacedTurn | None,
    reply_count: int | None,
    state: _VoiceScoreState,
    missing: int | None,
) -> int | None:
    start = caller.end_ms
    end = following.start_ms if following is not None else None
    gap = end - start if start is not None and end is not None else -1
    ending = state.ending if following is None else "unknown"
    unexpected = ending == "unexpected"
    repeated = _observe_reprompt(caller, following, gap)
    # Without delivery evidence, only a positive finding makes the exchange eligible.
    if reply_count is None and not missing and not unexpected and not repeated:
        return None

    count = (reply_count or 0) + (missing or 0)
    if missing is not None:
        state.measured.add("missing-answer")
    if ending != "unknown":
        state.measured.add("unexpected-call-end")
    if repeated is not None:
        state.measured.add("reprompt")
    if unexpected:
        count += _record_exchange_event(state.events, "unexpected-call-end", caller)
    if repeated and following is not None:
        count += _record_exchange_event(state.events, "reprompt", caller, end, following.id)
    return count


def _score_exchange(
    turns: list[_PlacedTurn],
    start: int,
    next_caller: int,
    clock: CallClock,
    state: _VoiceScoreState,
) -> None:
    caller = turns[start]
    following = turns[next_caller] if next_caller < len(turns) else None
    next_start = following.start_ms if following is not None else None
    until = clock.end_ms if following is None else next_start
    stop = until
    replies: int | None = None
    first_event = len(state.events)
    index = _next_speaker(turns, start + 1)
    while index < next_caller:
        turn = turns[index]
        index = _next_speaker(turns, index + 1)
        activity = _exchange_activity(turn, caller.end_ms, until, state)
        onset = activity.onset if activity is not None else None
        stop = _wait_through_reply(turn, onset, stop)
        if not _measured_reply(turn, activity, next_start):
            continue
        next_speaker = turns[index] if index < len(turns) else None
        count = _score_reply(turn, next_speaker, state, activity)
        if count is not None:
            replies = (replies or 0) + count
    for index in range(first_event, len(state.events)):
        state.events[index]["exchangeId"] = caller.id
    missing = _observe_wait(caller, stop, clock, state.events)
    count = _observe_exchange(caller, following, replies, state, missing=missing)
    if count is not None:
        state.finish_unit(count)


def _score_exchanges(turns: list[_PlacedTurn], clock: CallClock, state: _VoiceScoreState) -> None:
    index = next((i for i, turn in enumerate(turns) if turn.role == "caller"), len(turns))
    while index < len(turns):
        end = index + 1
        while end < len(turns) and turns[end].role != "caller":
            end += 1
        _score_exchange(turns, index, end, clock, state)
        index = end


def _score_replies(turns: list[_PlacedTurn], state: _VoiceScoreState) -> None:
    index = _next_speaker(turns, 0)
    while index < len(turns):
        turn = turns[index]
        index = _next_speaker(turns, index + 1)
        if turn.role == "assistant":
            following = turns[index] if index < len(turns) else None
            count = _score_reply(turn, following, state, _reply_activity(turn, state))
            if count is not None:
                state.finish_unit(count)


def _score_voice(
    value: object, default_name: str, codes: tuple[_VoiceCode, ...], unit: _VoiceUnit
) -> ScoreValue:
    exchanges = unit == "exchanges"
    timeline = read_voice_evidence(value, check_reprompts=exchanges)
    seek_dropout = "dropout" in codes
    state = _VoiceScoreState(
        codes=codes,
        ending=timeline.call_end_reason,
        component_eligible=dict.fromkeys((*codes, *_EXCHANGE_CODES) if exchanges else codes, 0),
        seek_dropout=seek_dropout,
        check_activity=exchanges or seek_dropout or "silent-reply" in codes,
        check_cutoff="abrupt-cutoff" in codes,
    )
    if exchanges:
        _score_exchanges(timeline.turns, CallClock(timeline), state)
    else:
        _score_replies(timeline.turns, state)
    eligible, passed = state.eligible, state.passed
    return ScoreValue(
        passed / eligible if eligible else 0,
        eligible > 0 and passed == eligible,
        f"{passed}/{eligible} {unit} clear of {default_name}",
        {
            "eligible": eligible,
            "passed": passed,
            "componentEligible": state.component_eligible,
            "eventCount": state.event_count,
            "events": state.events,
        },
    )


def _voice_scorer(
    output: _VoicePicker[_Output] | None,
    name: str,
    default_name: str,
    codes: tuple[_VoiceCode, ...],
    unit: _VoiceUnit = "replies",
) -> Scorer[object, _Output, object]:
    _check_options(default_name, output, name)

    @scorer(name=name, version="1")
    def check(_case: EvalCase[object, object], raw: _Output, _ctx: TrialContext) -> ScoreValue:
        return _score_voice(pick(raw, output), default_name, codes, unit)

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
    return _voice_scorer(output, name, "audio-integrity", _INTEGRITY_CODES)


def agent_responsiveness(
    *, output: _VoicePicker[_Output] | None = None, name: str = "agent-responsiveness"
) -> Scorer[object, _Output, object]:
    """Score the share of eligible caller exchanges without a responsiveness defect."""
    return _voice_scorer(output, name, "agent-responsiveness", ("silent-reply",), "exchanges")


def voice_reliability(
    *, output: _VoicePicker[_Output] | None = None, name: str = "voice-reliability"
) -> Scorer[object, _Output, object]:
    """Score the share of eligible caller exchanges without a responsiveness or integrity defect."""
    return _voice_scorer(output, name, "voice-reliability", _INTEGRITY_CODES, "exchanges")
