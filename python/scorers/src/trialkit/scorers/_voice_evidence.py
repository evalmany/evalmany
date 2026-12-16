"""Validate evidence on a single call clock."""

from __future__ import annotations

import re
from dataclasses import dataclass
from itertools import islice
from typing import Literal, NotRequired, TypedDict

from trialkit.core import Pcm16, SpeechSegment
from trialkit.core.adapter import misuse
from trialkit.core.internal import audio_integer, pcm_duration_ms, speech_segments_of
from trialkit.core.util import describe_value

from ._audio_pcm import ByteBudget

_Role = Literal["caller", "assistant", "system"]
_EndReason = Literal["completed", "caller-hangup", "assistant-hangup", "unexpected", "unknown"]
MAX_SAFE_INTEGER = 2**53 - 1
_ID = re.compile(r"[!-~]{1,64}")
_ASCII_WHITESPACE = re.compile(r"[ \t\n\r\f\v]+")
_ASCII_FOLD = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


class TimedAudioReply(TypedDict, total=False):
    """Optional recording and speech times on the call clock."""

    start_ms: int
    audio: Pcm16 | bytes | memoryview | None
    speech_segments: list[SpeechSegment] | tuple[SpeechSegment, ...]


class VoiceTurn(TimedAudioReply):
    """One recorded speaker on the call-relative millisecond clock."""

    id: str
    role: _Role
    end_ms: NotRequired[int]
    interrupted: NotRequired[bool]
    transcript: NotRequired[str]


class VoiceEvidence(TypedDict):
    """Ordered turns from a single call."""

    turns: list[VoiceTurn] | tuple[VoiceTurn, ...]
    call_end_ms: NotRequired[int]
    call_end_reason: NotRequired[_EndReason]


@dataclass(slots=True)
class _PlacedAudio:
    start_ms: int | None
    clip_end_ms: int | None
    audio: Pcm16 | None
    delivery_observed: bool
    speech: list[SpeechSegment] | None


@dataclass(slots=True)
class _PlacedTurn(_PlacedAudio):
    id: str
    role: str
    end_ms: int | None
    interrupted: bool
    reprompt_key: str | None


@dataclass(slots=True)
class _Timeline:
    turns: list[_PlacedTurn]
    call_end_ms: int | None
    call_end_reason: str


def record(value: object, field: str) -> dict[str, object]:
    if not isinstance(value, dict):
        raise misuse(ValueError(f"audio: {field} must be a dict"))
    return value


def id_of(value: object, seen: set[str]) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value) or value in seen:
        raise misuse(
            ValueError(
                "audio: evidence ids must be unique and contain "
                "1 to 64 printable ASCII characters without spaces"
            )
        )
    seen.add(value)
    return value


def time_of(field: str, value: object) -> int:
    result = audio_integer(value, 0, MAX_SAFE_INTEGER)
    if result is None:
        raise misuse(
            ValueError(
                f"audio: {field} must be a non-negative safe integer in milliseconds, "
                f"got {describe_value(value)}"
            )
        )
    return result


def _optional_time(entry: dict[str, object], name: str) -> int | None:
    return time_of(name, dict.get(entry, name)) if dict.__contains__(entry, name) else None


def _invalid_speech(detail: str) -> ValueError:
    return misuse(ValueError(f"audio: speech_segments: {detail}"))


def read_placed_audio(entry: dict[str, object], budget: ByteBudget) -> _PlacedAudio:
    start = _optional_time(entry, "start_ms")
    raw_audio = dict.get(entry, "audio")
    audio = None if raw_audio is None else budget.decode(raw_audio)
    clip_end = (
        time_of("clip end", start + pcm_duration_ms(audio))
        if audio is not None and start is not None
        else None
    )
    observed = dict.__contains__(entry, "audio")
    speech: list[SpeechSegment] | None
    if dict.__contains__(entry, "speech_segments"):
        speech = speech_segments_of(
            dict.get(entry, "speech_segments"),
            (start or 0) if clip_end is not None else 0,
            clip_end if clip_end is not None else MAX_SAFE_INTEGER,
            _invalid_speech,
        )
    else:
        speech = [] if observed and audio is None else None
    if observed and audio is None and speech:
        raise misuse(ValueError("audio: no delivery cannot have speech_segments"))
    return _PlacedAudio(start, clip_end, audio, observed, speech)


def _reprompt_key(text: str) -> str | None:
    if str.__len__(text) > 1024:
        return None
    if not str.isascii(text):
        encoded = str.encode(text, "utf-16-le", "surrogatepass")
        if len(encoded) > 2048:
            return None
        text = encoded.decode("utf-16-le", "surrogatepass")
    return _ASCII_WHITESPACE.sub(" ", text).strip(" ").translate(_ASCII_FOLD) or None


def _turn_of(
    raw: object, ids: set[str], budget: ByteBudget, *, check_reprompts: bool
) -> _PlacedTurn:
    entry = record(raw, "turn")
    id_ = id_of(dict.get(entry, "id"), ids)
    role = dict.get(entry, "role")
    if not isinstance(role, str) or role not in ("caller", "assistant", "system"):
        raise misuse(
            ValueError(
                f"audio: use caller, assistant or system for role, got {describe_value(role)}"
            )
        )
    interrupted = dict.get(entry, "interrupted", False)
    if not isinstance(interrupted, bool):
        raise misuse(
            ValueError(f"audio: interrupted must be a boolean, got {describe_value(interrupted)}")
        )
    transcript = dict.get(entry, "transcript")
    if dict.__contains__(entry, "transcript") and not isinstance(transcript, str):
        raise misuse(ValueError("audio: transcript must be a string when supplied"))
    placed = read_placed_audio(entry, budget)
    start_ms = placed.start_ms
    end_ms = _optional_time(entry, "end_ms")
    if start_ms is not None and end_ms is not None and end_ms < start_ms:
        raise misuse(ValueError("audio: end_ms cannot precede start_ms"))
    if role == "system" and placed.speech:
        raise misuse(ValueError("audio: a system turn cannot have speech_segments"))
    key = (
        _reprompt_key(transcript)
        if check_reprompts and role == "caller" and isinstance(transcript, str)
        else None
    )
    return _PlacedTurn(
        start_ms,
        placed.clip_end_ms,
        placed.audio,
        placed.delivery_observed,
        placed.speech,
        id_,
        role,
        end_ms,
        interrupted,
        key,
    )


def read_voice_evidence(value: object, *, check_reprompts: bool = False) -> _Timeline:
    evidence = record(value, "VoiceEvidence")
    end_ms = _optional_time(evidence, "call_end_ms")
    turns = dict.get(evidence, "turns")
    if type(turns) is not list and type(turns) is not tuple:
        raise misuse(
            ValueError("audio: turns must be a built-in list or tuple of at most 1000 entries")
        )
    entries = list(islice(turns, 1001))
    if len(entries) > 1000:
        raise misuse(ValueError("audio: turns must have at most 1000 entries"))
    reason = dict.get(evidence, "call_end_reason", "unknown")
    if not isinstance(reason, str) or reason not in (
        "completed",
        "caller-hangup",
        "assistant-hangup",
        "unexpected",
        "unknown",
    ):
        raise misuse(
            ValueError(
                f"audio: use a call end reason from VoiceEvidence, got {describe_value(reason)}"
            )
        )
    budget = ByteBudget()
    ids: set[str] = set()
    placed: list[_PlacedTurn] = []
    last_start = 0
    for raw in entries:
        turn = _turn_of(raw, ids, budget, check_reprompts=check_reprompts)
        if turn.start_ms is not None:
            if turn.start_ms < last_start:
                raise misuse(ValueError("audio: turn starts must be in call order"))
            last_start = turn.start_ms
        placed.append(turn)
    return _Timeline(placed, end_ms, reason)


@dataclass(slots=True)
class _Hold:
    start: int
    end: int
    before: int


class CallClock:
    """Union of placed holds, with prefix durations for arbitrary clock intervals."""

    def __init__(self, timeline: _Timeline) -> None:
        self._holds: list[_Hold] = []
        last_tick = -1
        for turn in timeline.turns:
            start, end = turn.start_ms, turn.end_ms
            speech_end = turn.speech[-1]["end_ms"] if turn.speech else -1
            clip_end = turn.clip_end_ms
            last_tick = max(
                last_tick,
                -1 if start is None else start,
                -1 if end is None else end,
                -1 if clip_end is None else clip_end,
                speech_end,
            )
            if turn.role != "system" or start is None or end is None:
                continue
            if not self._holds:
                self._holds.append(_Hold(start, end, 0))
                continue
            previous = self._holds[-1]
            if start <= previous.end:
                previous.end = max(previous.end, end)
            else:
                before = previous.before + (previous.end - previous.start)
                self._holds.append(_Hold(start, end, before))
        self.end_ms = (
            timeline.call_end_ms
            if timeline.call_end_ms is not None
            else (last_tick if last_tick >= 0 else None)
        )

    def idle_ms(self, start: int, end: int) -> int:
        return end - start - (self._held_through(end) - self._held_through(start))

    def _held_through(self, at: int) -> int:
        low, high = 0, len(self._holds)
        while low < high:
            mid = (low + high) // 2
            if self._holds[mid].start <= at:
                low = mid + 1
            else:
                high = mid
        if low == 0:
            return 0
        hold = self._holds[low - 1]
        return hold.before + (min(at, hold.end) - hold.start)
