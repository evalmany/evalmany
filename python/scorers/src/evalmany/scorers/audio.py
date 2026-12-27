"""Check recorded PCM16 delivery and app-supplied speech timing."""

from __future__ import annotations

import struct
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Literal, Never, TypedDict, TypeVar

from evalmany.core import (
    EvalCase,
    Pcm16,
    Scorer,
    ScoreValue,
    SpeechSegment,
    TranscriptionClient,
    TrialContext,
    scorer,
)
from evalmany.core.adapter import misuse
from evalmany.core.internal import audio_integer, call_in_thread
from evalmany.core.util import describe_value

from ._audio_common import check_audio_model, check_audio_options
from ._audio_pcm import MAX_BYTES, ByteBudget, digitally_silent, parse_wav
from ._common import pick
from ._speech_intelligibility import speech_intelligibility
from ._turn_taking_naturalness import turn_taking_naturalness
from ._voice_consistency import voice_consistency
from ._voice_evidence import (
    MAX_SAFE_INTEGER,
    CallClock,
    TimedAudioReply,
    VoiceEvidence,
    VoiceTurn,
    _PlacedAudio,
    _PlacedTurn,
    _Timeline,
    id_of,
    read_placed_audio,
    read_voice_evidence,
    record,
    time_of,
)
from ._voice_signal import (
    FrameRange,
    active_tail,
    dropout_range,
    first_active_frame,
    frame_count,
    held_tone_range,
    loop_range,
)
from ._voice_timing import (
    next_caller_index,
    reply_speech,
    resolve_exchange_speech,
    resolve_speech,
)

__all__ = [
    "AudioReply",
    "Pcm16",
    "Scorer",
    "SpeechSegment",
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
    "speech_intelligibility",
    "turn_taking_naturalness",
    "voice_consistency",
    "voice_reliability",
]


class AudioReply(TypedDict):
    """An assistant clip selected for clipping. Bare bytes are a WAV container."""

    id: str
    audio: Pcm16 | bytes | memoryview


class VoiceExchange(TypedDict):
    """A caller speech endpoint and an assistant reply on the same clock."""

    id: str
    caller_speech_end_ms: int
    reply: TimedAudioReply


_Output = TypeVar("_Output")
_VoiceCode = Literal[
    "dead-stream", "dropout", "held-tone", "abrupt-cutoff", "loop", "clipping", "silent-reply"
]
_ExchangeCode = Literal["missing-answer", "unexpected-call-end", "reprompt"]
_EXCHANGE_CODES: tuple[_ExchangeCode, ...] = ("missing-answer", "unexpected-call-end", "reprompt")
_INTEGRITY_CODES: tuple[_VoiceCode, ...] = (
    "abrupt-cutoff",
    "loop",
    "dropout",
    "clipping",
    "silent-reply",
)
_VoicePicker = Callable[[_Output], VoiceEvidence]


_Event = dict[str, int | str]
_Observe = Callable[[dict[str, object], str, ByteBudget, list[_Event]], int]
_MAX_EVENTS = 32
_DEFAULT_MIN_RUN_FRAMES = 3
_SAMPLE = struct.Struct("<h")


def _limit_of(name: str, field: str, value: object, minimum: int, maximum: int) -> int:
    result = audio_integer(value, minimum, maximum)
    if result is None:
        raise ValueError(
            f"{name}: {field} must be an integer from {minimum} to {maximum}, "
            f"got {describe_value(value)}"
        )
    return result


def _visit_audio(
    evidence: object, visit: Callable[[dict[str, object], str, ByteBudget], None]
) -> int:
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
    budget = ByteBudget()
    for _ in range(eligible):
        entry = record(next(entries, None), "observation")
        id_ = id_of(dict.get(entry, "id"), ids)
        visit(entry, id_, budget)
    return eligible


@dataclass(slots=True)
class _ClipScore:
    eligible: int = 0
    passed: int = 0
    event_count: int = 0
    events: list[_Event] = field(default_factory=list)

    def result(self, limit: dict[str, int], reason_suffix: str) -> ScoreValue:
        eligible, passed = self.eligible, self.passed
        return ScoreValue(
            passed / eligible if eligible else 0,
            eligible > 0 and passed == eligible,
            f"{passed}/{eligible} {reason_suffix}",
            {
                **limit,
                "eligible": eligible,
                "passed": passed,
                "eventCount": self.event_count,
                "events": self.events,
            },
        )


def _score_audio(
    evidence: object, limit: dict[str, int], reason_suffix: str, observe: _Observe
) -> ScoreValue:
    summary = _ClipScore()

    def visit(entry: dict[str, object], id_: str, budget: ByteBudget) -> None:
        count = observe(entry, id_, budget, summary.events)
        summary.passed += count == 0
        summary.event_count += count

    summary.eligible = _visit_audio(evidence, visit)
    return summary.result(limit, reason_suffix)


def audio_clipping(
    *,
    output: Callable[[_Output], list[AudioReply] | tuple[AudioReply, ...]] | None = None,
    min_run_frames: float = _DEFAULT_MIN_RUN_FRAMES,
    name: str = "audio-clipping",
) -> Scorer[object, _Output, object]:
    """Fail an assistant reply with a consecutive run at either PCM16 rail."""
    check_audio_options("audio_clipping", output, name)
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
    model: TranscriptionClient | None = None,
    name: str = "response-latency",
) -> Scorer[object, _Output, object]:
    """Fail a late or known silent assistant reply using its speech times."""
    check_audio_options("response_latency", output, name)
    if model is not None:
        check_audio_model(model, "response_latency", "transcribe")
    limit = _limit_of(name, "max_latency_ms", max_latency_ms, 0, MAX_SAFE_INTEGER)
    version = f"1:maxLatencyMs={limit}"
    if model is None:

        @scorer(name=name, version=version)
        def local(_case: EvalCase[object, object], raw: _Output, _ctx: TrialContext) -> ScoreValue:
            return _score_latency(_read_exchanges(pick(raw, output)), limit)

        return local

    @scorer(name=name, version=version)
    async def check(_case: EvalCase[object, object], raw: _Output, ctx: TrialContext) -> ScoreValue:
        exchanges = await call_in_thread(lambda: _read_exchanges(pick(raw, output)))
        for exchange in exchanges:
            await resolve_speech(exchange.reply, model, ctx)
        return _score_latency(exchanges, limit)

    return check


@dataclass(slots=True)
class _LatencyExchange:
    id: str
    caller_end: int
    reply: _PlacedAudio


def _read_exchanges(evidence: object) -> list[_LatencyExchange]:
    exchanges: list[_LatencyExchange] = []

    def visit(entry: dict[str, object], id_: str, budget: ByteBudget) -> None:
        caller_end = time_of("caller_speech_end_ms", dict.get(entry, "caller_speech_end_ms"))
        reply = read_placed_audio(record(dict.get(entry, "reply"), "reply"), budget)
        exchanges.append(_LatencyExchange(id_, caller_end, reply))

    _visit_audio(evidence, visit)
    return exchanges


def _score_latency(exchanges: list[_LatencyExchange], max_latency_ms: int) -> ScoreValue:
    summary = _ClipScore()
    for exchange in exchanges:
        reply = exchange.reply
        if reply.speech is None:
            continue
        summary.eligible += 1
        if not reply.speech:
            if len(summary.events) < _MAX_EVENTS:
                event: _Event = {"code": "silent-reply", "id": exchange.id}
                if reply.start_ms is not None:
                    event["startMs"] = reply.start_ms
                if reply.clip_end_ms is not None:
                    event["endMs"] = reply.clip_end_ms
                summary.events.append(event)
            continue
        onset = reply.speech[0]["start_ms"]
        latency_ms = onset - exchange.caller_end
        if latency_ms <= max_latency_ms:
            summary.passed += 1
        elif len(summary.events) < _MAX_EVENTS:
            summary.events.append(
                {
                    "code": "late-response",
                    "id": exchange.id,
                    "startMs": exchange.caller_end,
                    "endMs": onset,
                    "latencyMs": latency_ms,
                }
            )
    summary.event_count = summary.eligible - summary.passed
    return summary.result(
        {"maxLatencyMs": max_latency_ms}, "exchanges within latency limit and not silent"
    )


def _barge_in_or_resumption(following: _PlacedTurn | None, clip_end_ms: int) -> bool:
    if following is None or following.start_ms is None:
        return False
    gap = following.start_ms - clip_end_ms
    if following.role == "caller":
        return gap <= 0
    clip = following.audio
    if clip is None or gap > 500:
        return False
    onset = first_active_frame(clip)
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
    code: _VoiceCode, clip: Pcm16, *, cutoff: bool | None
) -> tuple[FrameRange, int | None] | None:
    if code == "held-tone":
        return held_tone_range(clip)
    span: FrameRange | None = None
    if code == "dead-stream":
        if digitally_silent(clip):
            span = 0, frame_count(clip)
    elif code == "dropout":
        span = dropout_range(clip)
    elif code == "abrupt-cutoff" and cutoff:
        span = active_tail(clip)
    elif code == "loop":
        span = loop_range(clip)
    return (span, None) if span is not None else None


def _record_silent_reply(turn: _PlacedTurn, events: list[_Event]) -> int:
    if len(events) >= _MAX_EVENTS:
        return 1
    event: _Event = {"code": "silent-reply", "id": turn.id}
    clip = turn.audio
    if clip is not None:
        event.update(startFrame=0, endFrame=frame_count(clip), sampleRateHz=clip.sample_rate_hz)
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
    events: list[_Event],
    *,
    silent: bool | None,
    cutoff: bool | None,
) -> int | None:
    clip = turn.audio
    if code == "silent-reply":
        if silent is None:
            return None
        return _record_silent_reply(turn, events) if silent else 0
    if clip is None or (code == "abrupt-cutoff" and cutoff is None):
        return None
    if code == "clipping":
        return _clipping(clip, turn.id, _DEFAULT_MIN_RUN_FRAMES, events)
    finding = _find_voice_signal(code, clip, cutoff=cutoff)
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
    check_integrity: bool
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


def _silent_signal(turn: _PlacedTurn) -> bool | None:
    if turn.audio is not None:
        return digitally_silent(turn.audio)
    return True if turn.delivery_observed else None


def _score_reply(
    turn: _PlacedTurn,
    following: _PlacedTurn | None,
    state: _VoiceScoreState,
    *,
    silent: bool | None,
) -> int | None:
    cutoff = (
        _cutoff_may_be_unexpected(turn, following, state.ending)
        if state.check_cutoff and turn.audio is not None
        else None
    )
    count: int | None = None
    for code in state.codes:
        observed = _observe_voice(code, turn, state.events, silent=silent, cutoff=cutoff)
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


def _observe_wait(
    caller_id: str, start: int | None, stop: int | None, clock: CallClock, events: list[_Event]
) -> int | None:
    if start is None or stop is None or stop < start:
        return None
    if clock.idle_ms(start, stop) <= 1000:
        return 0
    if len(events) < _MAX_EVENTS:
        events.append({"code": "missing-answer", "id": caller_id, "startMs": start, "endMs": stop})
    return 1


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
    caller_end = caller.speech[-1]["end_ms"] if caller.speech else None
    stop = until
    unknown = float("inf")
    observed = False
    defects = 0
    first_event = len(state.events)
    index = _next_speaker(turns, start + 1)
    while index < next_caller:
        turn = turns[index]
        index = _next_speaker(turns, index + 1)
        timing = reply_speech(
            turn, caller_end or 0, float("inf") if until is None else until, next_start
        )
        if timing == "outside":
            continue
        silent = None
        if timing == "unknown":
            unknown = min(unknown, turn.start_ms or 0)
        else:
            observed = True
            silent = timing == "silent"
            if isinstance(timing, int):
                stop = timing if stop is None else min(stop, timing)
        if state.check_integrity and silent is not True and _silent_signal(turn):
            silent = True
        next_speaker = turns[index] if index < len(turns) else None
        defects += _score_reply(turn, next_speaker, state, silent=silent) or 0
    for index in range(first_event, len(state.events)):
        state.events[index]["exchangeId"] = caller.id
    missing = _observe_wait(
        caller.id,
        caller_end,
        stop if stop is not None and unknown >= stop else None,
        clock,
        state.events,
    )
    count = _observe_exchange(
        caller, following, defects if observed or defects else None, state, missing=missing
    )
    if count is not None:
        state.finish_unit(count)
    else:
        state.measured.clear()


def _score_exchanges(turns: list[_PlacedTurn], clock: CallClock, state: _VoiceScoreState) -> None:
    index = next_caller_index(turns, 0)
    while index < len(turns):
        end = next_caller_index(turns, index + 1)
        _score_exchange(turns, index, end, clock, state)
        index = end


def _score_replies(turns: list[_PlacedTurn], state: _VoiceScoreState) -> None:
    check_silence = "silent-reply" in state.codes
    index = _next_speaker(turns, 0)
    while index < len(turns):
        turn = turns[index]
        index = _next_speaker(turns, index + 1)
        if turn.role == "assistant":
            following = turns[index] if index < len(turns) else None
            count = _score_reply(
                turn, following, state, silent=_silent_signal(turn) if check_silence else None
            )
            if count is not None:
                state.finish_unit(count)


def _score_voice(
    timeline: _Timeline,
    default_name: str,
    codes: tuple[_VoiceCode, ...],
    clock: CallClock | None = None,
) -> ScoreValue:
    exchanges = clock is not None
    state = _VoiceScoreState(
        codes=codes,
        ending=timeline.call_end_reason,
        component_eligible=dict.fromkeys((*codes, *_EXCHANGE_CODES) if exchanges else codes, 0),
        check_integrity=exchanges and "clipping" in codes,
        check_cutoff="abrupt-cutoff" in codes,
    )
    if clock is not None:
        _score_exchanges(timeline.turns, clock, state)
    else:
        _score_replies(timeline.turns, state)
    eligible, passed = state.eligible, state.passed
    return ScoreValue(
        passed / eligible if eligible else 0,
        eligible > 0 and passed == eligible,
        f"{passed}/{eligible} {'exchanges' if exchanges else 'replies'} clear of {default_name}",
        {
            "eligible": eligible,
            "passed": passed,
            "componentEligible": state.component_eligible,
            "eventCount": state.event_count,
            "events": state.events,
        },
    )


def _voice_scorer(
    factory: str,
    output: _VoicePicker[_Output] | None,
    name: str,
    codes: tuple[_VoiceCode, ...],
) -> Scorer[object, _Output, object]:
    check_audio_options(factory, output, name)
    default_name = factory.replace("_", "-")

    @scorer(name=name, version="1")
    def check(_case: EvalCase[object, object], raw: _Output, _ctx: TrialContext) -> ScoreValue:
        return _score_voice(read_voice_evidence(pick(raw, output)), default_name, codes)

    return check


def _voice_exchange_scorer(
    factory: str,
    output: _VoicePicker[_Output] | None,
    name: str,
    codes: tuple[_VoiceCode, ...],
    model: TranscriptionClient | None,
) -> Scorer[object, _Output, object]:
    check_audio_options(factory, output, name)
    if model is not None:
        check_audio_model(model, factory, "transcribe")
    default_name = factory.replace("_", "-")
    if model is None:

        @scorer(name=name, version="1")
        def local(_case: EvalCase[object, object], raw: _Output, _ctx: TrialContext) -> ScoreValue:
            timeline = read_voice_evidence(pick(raw, output), check_reprompts=True)
            return _score_voice(timeline, default_name, codes, CallClock(timeline))

        return local

    @scorer(name=name, version="1")
    async def check(_case: EvalCase[object, object], raw: _Output, ctx: TrialContext) -> ScoreValue:
        timeline = await call_in_thread(
            lambda: read_voice_evidence(pick(raw, output), check_reprompts=True)
        )
        clock = CallClock(timeline)
        await resolve_exchange_speech(timeline.turns, clock.end_ms, model, ctx)
        return await call_in_thread(lambda: _score_voice(timeline, default_name, codes, clock))

    return check


def dead_stream(
    *, output: _VoicePicker[_Output] | None = None, name: str = "dead-stream"
) -> Scorer[object, _Output, object]:
    """Find an assistant clip with only zero PCM samples."""
    return _voice_scorer("dead_stream", output, name, ("dead-stream",))


def audio_dropout(
    *, output: _VoicePicker[_Output] | None = None, name: str = "audio-dropout"
) -> Scorer[object, _Output, object]:
    """Find an internal digital gap between sustained active windows."""
    return _voice_scorer("audio_dropout", output, name, ("dropout",))


def held_tone(
    *, output: _VoicePicker[_Output] | None = None, name: str = "held-tone"
) -> Scorer[object, _Output, object]:
    """Find a held periodic waveform on one channel."""
    return _voice_scorer("held_tone", output, name, ("held-tone",))


def abrupt_cutoff(
    *, output: _VoicePicker[_Output] | None = None, name: str = "abrupt-cutoff"
) -> Scorer[object, _Output, object]:
    """Find an active clip edge with placement or call-end evidence of a cut-off."""
    return _voice_scorer("abrupt_cutoff", output, name, ("abrupt-cutoff",))


def audio_loop(
    *, output: _VoicePicker[_Output] | None = None, name: str = "audio-loop"
) -> Scorer[object, _Output, object]:
    """Find three adjacent copies of a modulated PCM segment."""
    return _voice_scorer("audio_loop", output, name, ("loop",))


def audio_glitch(
    *, output: _VoicePicker[_Output] | None = None, name: str = "audio-glitch"
) -> Scorer[object, _Output, object]:
    """Score the share of eligible replies without a glitch."""
    return _voice_scorer(
        "audio_glitch",
        output,
        name,
        ("held-tone", "dead-stream", "abrupt-cutoff", "clipping"),
    )


def audio_integrity(
    *, output: _VoicePicker[_Output] | None = None, name: str = "audio-integrity", **unknown: Never
) -> Scorer[object, _Output, object]:
    """Score local delivery defects, without a model or speech timing."""
    if unknown:
        option = describe_value(next(iter(unknown)))
        raise misuse(TypeError(f"audio_integrity: {option} is not an option"))
    return _voice_scorer("audio_integrity", output, name, _INTEGRITY_CODES)


def agent_responsiveness(
    *,
    output: _VoicePicker[_Output] | None = None,
    name: str = "agent-responsiveness",
    model: TranscriptionClient | None = None,
) -> Scorer[object, _Output, object]:
    """Score the share of eligible caller exchanges without a responsiveness defect."""
    return _voice_exchange_scorer("agent_responsiveness", output, name, ("silent-reply",), model)


def voice_reliability(
    *,
    output: _VoicePicker[_Output] | None = None,
    name: str = "voice-reliability",
    model: TranscriptionClient | None = None,
) -> Scorer[object, _Output, object]:
    """Score the share of eligible caller exchanges without a responsiveness or integrity defect."""
    return _voice_exchange_scorer("voice_reliability", output, name, _INTEGRITY_CODES, model)
