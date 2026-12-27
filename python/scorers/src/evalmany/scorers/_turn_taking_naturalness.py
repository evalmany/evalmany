"""Score response waits and interruptions from app-provided speech intervals."""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from typing import Generic, Literal, NotRequired, TypedDict, TypeVar

from evalmany.core import (
    EvalCase,
    Scorer,
    ScoreValue,
    SpeechSegment,
    TranscriptionClient,
    TrialContext,
    scorer,
)
from evalmany.core.internal import call_in_thread, js_number

from ._audio_common import check_audio_model, check_audio_options, check_audio_threshold
from ._common import pick
from ._voice_evidence import VoiceEvidence, _PlacedTurn, read_voice_evidence
from ._voice_timing import next_caller_index, resolve_speech

_O = TypeVar("_O")
_WHO = "turn_taking_naturalness"
_MAX_EVENTS = 32
_MAX_WAIT = 4000
_MAX_SHIFT = 2000
_FLOOR_WINDOW = 300
_FLOOR_SPEECH = 200
_COLLISION = 500
_BACKS_OFF = 1500
_TALK_OVER = 1000
_CALLER_LINE = 1000
_LONG_SILENCE = 4000

_Interruption = Literal["agent-interruption", "caller-interruption"]
_Code = Literal["late-response", "delay-shift", "agent-interruption", "caller-interruption"]
_CODES: tuple[_Code, ...] = (
    "late-response",
    "delay-shift",
    "agent-interruption",
    "caller-interruption",
)


class _Event(TypedDict):
    code: _Code
    id: str
    callerId: str
    startMs: int
    endMs: int
    delayMs: NotRequired[int]
    kind: NotRequired[Literal["false-start", "talk-over", "collision"]]
    overlapMs: NotRequired[int]


@dataclass(slots=True)
class _SpeechTurn:
    id: str
    spans: list[SpeechSegment]
    start: int
    end: int


@dataclass(slots=True)
class _Reply(_SpeechTurn):
    checks: dict[_Code, _Event | None] = field(default_factory=dict)
    long_caller_silence: bool | None = None


@dataclass(slots=True)
class _SpeakerTimelines:
    caller: list[SpeechSegment]
    assistant: list[SpeechSegment]


@dataclass(slots=True)
class _Wait:
    reply: _Reply
    caller_id: str
    caller_end: int
    ms: int


def _can_time(turn: _PlacedTurn) -> bool:
    if turn.speech is not None:
        return bool(turn.speech)
    return turn.audio is not None and turn.start_ms is not None


async def _collect_timings(
    turns: list[_PlacedTurn], model: TranscriptionClient | None, ctx: TrialContext
) -> dict[str, int]:
    dispatch = (
        model is not None
        and any(turn.role == "caller" and _can_time(turn) for turn in turns)
        and any(turn.role == "assistant" and _can_time(turn) for turn in turns)
    )
    sources = {"supplied": 0, "model": 0, "nonDelivery": 0, "unknown": 0}
    for turn in turns:
        if turn.role == "system":
            continue
        if turn.audio is None and turn.delivery_observed:
            sources["nonDelivery"] += 1
        elif turn.speech is not None:
            sources["supplied"] += 1
        elif dispatch and model is not None and _can_time(turn):
            await resolve_speech(turn, model, ctx)
            sources["model"] += 1
        else:
            sources["unknown"] += 1
    return sources


def _first_response(
    turns: list[_PlacedTurn], start: int, until: int, replies: dict[str, _Reply]
) -> _Reply | None:
    first: _Reply | None = None
    unknown_start = float("inf")
    for i in range(start, until):
        turn = turns[i]
        if turn.role != "assistant":
            continue
        if turn.speech is None:
            unknown_start = min(unknown_start, turn.start_ms or 0)
        reply = replies.get(turn.id)
        if reply is not None and (first is None or reply.start < first.start):
            first = reply
    return first if first is not None and unknown_start >= first.start else None


def _waits(
    turns: list[_PlacedTurn], replies: dict[str, _Reply], caller_speech: list[SpeechSegment]
) -> list[_Wait]:
    waits: list[_Wait] = []
    index = next_caller_index(turns, 0)
    while index < len(turns):
        caller = turns[index]
        following = next_caller_index(turns, index + 1)
        if caller.speech:
            end = caller.speech[-1]["end_ms"]
            reply = _first_response(turns, index + 1, following, replies)
            next_speech = bisect_right(caller_speech, end, key=_span_end)
            onset = (
                max(end, caller_speech[next_speech]["start_ms"])
                if next_speech < len(caller_speech)
                else float("inf")
            )
            if reply is not None and end <= reply.start <= onset:
                waits.append(_Wait(reply, caller.id, end, reply.start - end))
        index = following
    return waits


def _wait_event(code: _Code, wait: _Wait) -> _Event:
    return _Event(
        code=code,
        id=wait.reply.id,
        callerId=wait.caller_id,
        startMs=wait.caller_end,
        endMs=wait.reply.start,
        delayMs=wait.ms,
    )


def _check_waits(waits: list[_Wait]) -> None:
    for wait in waits:
        wait.reply.checks["late-response"] = (
            _wait_event("late-response", wait) if wait.ms > _MAX_WAIT else None
        )
    if len(waits) < 3:
        return
    ordered = sorted(wait.ms for wait in waits)
    lower, upper = ordered[(len(ordered) - 1) // 2], ordered[len(ordered) // 2]
    for wait in waits:
        shift = abs((wait.ms - lower) / 2 + (wait.ms - upper) / 2)
        wait.reply.checks["delay-shift"] = (
            _wait_event("delay-shift", wait) if shift > _MAX_SHIFT else None
        )


def _span_end(span: SpeechSegment) -> int:
    return span["end_ms"]


def _speech_timeline(turns: Iterable[_SpeechTurn]) -> list[SpeechSegment]:
    """Coalesce speech without changing the spans used for attribution."""
    spans = [span for turn in turns for span in turn.spans]
    if not spans:
        return spans
    spans.sort(key=lambda span: span["start_ms"])
    current = spans[0]
    end = current["end_ms"]
    write = 0
    for i in range(1, len(spans)):
        following = spans[i]
        if following["start_ms"] <= end:
            end = max(end, following["end_ms"])
            continue
        spans[write] = (
            current
            if end == current["end_ms"]
            else SpeechSegment(start_ms=current["start_ms"], end_ms=end)
        )
        write += 1
        current, end = following, following["end_ms"]
    spans[write] = (
        current
        if end == current["end_ms"]
        else SpeechSegment(start_ms=current["start_ms"], end_ms=end)
    )
    del spans[write + 1 :]
    return spans


def _turn_start(turn: _SpeechTurn) -> int:
    return turn.start


_T = TypeVar("_T", bound=_SpeechTurn)


class _SpeechOrder(Generic[_T]):
    """Index speech onsets and bound the search for a still-speaking turn."""

    def __init__(self, turns: list[_T]) -> None:
        turns.sort(key=_turn_start)
        self.turns = turns
        self._latest_ends: list[int] = []
        latest = 0
        for turn in turns:
            latest = max(latest, turn.end)
            self._latest_ends.append(latest)

    def at(self, time: int, *, include_tie: bool = True) -> _T | None:
        bisect = bisect_right if include_tie else bisect_left
        first_after = bisect(self.turns, time, key=_turn_start)
        for i in range(first_after - 1, -1, -1):
            if self._latest_ends[i] <= time:
                break
            turn = self.turns[i]
            span = bisect_right(turn.spans, time, key=_span_end)
            if span < len(turn.spans) and turn.spans[span]["start_ms"] <= time:
                return turn
        return self.turns[first_after - 1] if first_after else None


def _has_speech(spans: list[SpeechSegment], start: int, end: int, minimum: int) -> bool:
    ms = 0
    for i in range(bisect_right(spans, start, key=_span_end), len(spans)):
        span = spans[i]
        if span["start_ms"] >= end:
            break
        ms += min(end, span["end_ms"]) - max(start, span["start_ms"])
        if ms >= minimum:
            return True
    return False


def _shared_speech(speech: _SpeakerTimelines, start: int, end: int) -> int:
    caller, assistant = speech.caller, speech.assistant
    i = bisect_right(caller, start, key=_span_end)
    j = bisect_right(assistant, start, key=_span_end)
    ms = 0
    while i < len(caller) and j < len(assistant):
        a, b = caller[i], assistant[j]
        onset = max(start, a["start_ms"], b["start_ms"])
        if onset >= end:
            break
        ms += max(0, min(end, a["end_ms"], b["end_ms"]) - onset)
        if a["end_ms"] <= b["end_ms"]:
            i += 1
        if b["end_ms"] <= a["end_ms"]:
            j += 1
    return ms


def _long_silence_before(spans: list[SpeechSegment], time: int) -> bool:
    i = bisect_right(spans, time, key=_span_end)
    if i < len(spans) and spans[i]["start_ms"] < time:
        return False
    return i > 0 and time - spans[i - 1]["end_ms"] > _LONG_SILENCE


def _flag_interruption(
    speech: _SpeakerTimelines,
    reply: _Reply,
    caller: _SpeechTurn,
    code: _Interruption,
    *,
    collision: bool = False,
) -> None:
    if reply.checks.get(code) is not None:
        return
    reply.checks[code] = None
    speaker = reply if code == "agent-interruption" else caller
    other = speech.caller if code == "agent-interruption" else speech.assistant
    backs_off = speaker.end - speaker.start <= _BACKS_OFF
    qualifies = (
        backs_off
        if collision
        else _has_speech(other, speaker.start - _FLOOR_WINDOW, speaker.start, _FLOOR_SPEECH)
    )
    if not qualifies:
        return
    overlap = _shared_speech(speech, caller.start if collision else speaker.start, speaker.end)
    if overlap == 0 or (not backs_off and overlap < _TALK_OVER):
        return
    reply.checks[code] = _Event(
        code=code,
        id=reply.id,
        callerId=caller.id,
        startMs=speaker.start,
        endMs=speaker.end,
        kind="collision" if collision else ("false-start" if backs_off else "talk-over"),
        overlapMs=overlap,
    )


def _check_interruptions(
    speech: _SpeakerTimelines, callers: list[_SpeechTurn], replies: Iterable[_Reply]
) -> None:
    caller_order = _SpeechOrder(callers)
    reply_order = _SpeechOrder(list(replies))
    for reply in reply_order.turns:
        caller = caller_order.at(reply.start, include_tie=False)
        if caller is not None:
            _flag_interruption(speech, reply, caller, "agent-interruption")
    for caller in caller_order.turns:
        owner = reply_order.at(caller.start)
        if owner is None:
            continue
        if caller.start - owner.start <= _COLLISION:
            if owner.long_caller_silence is None:
                owner.long_caller_silence = _long_silence_before(speech.caller, owner.start)
            if not owner.long_caller_silence:
                _flag_interruption(speech, owner, caller, "agent-interruption", collision=True)
        elif _has_speech(speech.caller, caller.start, caller.end, _CALLER_LINE):
            _flag_interruption(speech, owner, caller, "caller-interruption")


def _summarize(replies: Iterable[_Reply], data: dict[str, object], threshold: float) -> ScoreValue:
    component_eligible = dict.fromkeys(_CODES, 0)
    events: list[_Event] = []
    eligible = passed = event_count = 0
    for reply in replies:
        if not reply.checks:
            continue
        eligible += 1
        previous_count = event_count
        for code in _CODES:
            if code not in reply.checks:
                continue
            component_eligible[code] += 1
            event = reply.checks[code]
            if event is not None:
                event_count += 1
                if len(events) < _MAX_EVENTS:
                    events.append(event)
        if previous_count == event_count:
            passed += 1
    value = passed / eligible if eligible else 0
    return ScoreValue(
        value,
        eligible > 0 and value >= threshold,
        f"{passed}/{eligible} timed replies without a delay or interruption flag",
        {
            **data,
            "threshold": threshold,
            "eligible": eligible,
            "passed": passed,
            "componentEligible": component_eligible,
            "eventCount": event_count,
            "events": events,
        },
    )


def _rhythm(turns: list[_PlacedTurn], data: dict[str, object], threshold: float) -> ScoreValue:
    callers: list[_SpeechTurn] = []
    replies: dict[str, _Reply] = {}
    for turn in turns:
        if not turn.speech:
            continue
        start, end = turn.speech[0]["start_ms"], turn.speech[-1]["end_ms"]
        if turn.role == "caller":
            callers.append(_SpeechTurn(turn.id, turn.speech, start, end))
        elif turn.role == "assistant":
            replies[turn.id] = _Reply(turn.id, turn.speech, start, end)
    speech = _SpeakerTimelines(_speech_timeline(callers), _speech_timeline(replies.values()))
    _check_waits(_waits(turns, replies, speech.caller))
    _check_interruptions(speech, callers, replies.values())
    return _summarize(replies.values(), data, threshold)


def turn_taking_naturalness(
    *,
    output: Callable[[_O], VoiceEvidence | None] | None = None,
    model: TranscriptionClient | None = None,
    threshold: float = 0.5,
    name: str = "turn-taking-naturalness",
) -> Scorer[object, _O, object]:
    """Score the share of timed assistant replies without a delay or interruption flag."""
    check_audio_options(_WHO, output, name)
    check_audio_threshold(_WHO, threshold)
    model_id = check_audio_model(model, _WHO, "transcribe") if model is not None else None

    @scorer(name=name, version=f"1:threshold={js_number(threshold)}")
    async def evaluate(_case: EvalCase[object, object], raw: _O, ctx: TrialContext) -> ScoreValue:
        timeline = await call_in_thread(lambda: read_voice_evidence(pick(raw, output)))
        sources = await _collect_timings(timeline.turns, model, ctx)
        data: dict[str, object] = {"timingSources": sources}
        if model_id is not None:
            data["modelId"] = model_id
        return await call_in_thread(lambda: _rhythm(timeline.turns, data, threshold))

    return evaluate
