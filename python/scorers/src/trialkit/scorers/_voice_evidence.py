"""Validate evidence on a single call clock."""

from __future__ import annotations

import re
from dataclasses import dataclass
from itertools import islice
from typing import Literal, NotRequired, TypedDict

from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value

from ._audio_pcm import ByteBudget, Pcm16, integer

_Role = Literal["caller", "assistant", "system"]
_EndReason = Literal["completed", "caller-hangup", "assistant-hangup", "unexpected", "unknown"]
MAX_SAFE_INTEGER = 2**53 - 1
_ID = re.compile(r"[!-~]{1,64}")
_ASCII_WHITESPACE = re.compile(r"[ \t\n\r\f\v]+")
_ASCII_FOLD = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


class VoiceTurn(TypedDict):
    """One recorded speaker on the call-relative millisecond clock."""

    id: str
    role: _Role
    start_ms: NotRequired[int]
    end_ms: NotRequired[int]
    interrupted: NotRequired[bool]
    audio: NotRequired[Pcm16 | bytes | memoryview | None]
    transcript: NotRequired[str]


class VoiceEvidence(TypedDict):
    """Ordered turns from a single call."""

    turns: list[VoiceTurn] | tuple[VoiceTurn, ...]
    call_end_ms: NotRequired[int]
    call_end_reason: NotRequired[_EndReason]


@dataclass(slots=True)
class _PlacedTurn:
    id: str
    role: str
    start_ms: int | None
    end_ms: int | None
    clip_end_ms: int | None
    interrupted: bool
    audio: Pcm16 | None
    delivery_observed: bool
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
    result = integer(value, 0, MAX_SAFE_INTEGER)
    if result is None:
        raise misuse(
            ValueError(
                f"audio: {field} must be a non-negative safe integer in milliseconds, "
                f"got {describe_value(value)}"
            )
        )
    return result


def placed_clip_end(start_ms: int, audio: Pcm16) -> int:
    frames = len(audio.pcm) // (audio.channels * 2)
    rate = audio.sample_rate_hz
    return time_of("clip end", start_ms + (frames * 1000 + rate - 1) // rate)


def _optional_time(entry: dict[str, object], name: str) -> int | None:
    return time_of(name, dict.get(entry, name)) if dict.__contains__(entry, name) else None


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
    start_ms = _optional_time(entry, "start_ms")
    end_ms = _optional_time(entry, "end_ms")
    if start_ms is not None and end_ms is not None and end_ms < start_ms:
        raise misuse(ValueError("audio: end_ms cannot precede start_ms"))
    raw_audio = dict.get(entry, "audio")
    audio = None if raw_audio is None else budget.decode(raw_audio)
    clip_end_ms = (
        placed_clip_end(start_ms, audio) if audio is not None and start_ms is not None else None
    )
    observed = dict.__contains__(entry, "audio")
    key = (
        _reprompt_key(transcript)
        if check_reprompts and role == "caller" and isinstance(transcript, str)
        else None
    )
    return _PlacedTurn(id_, role, start_ms, end_ms, clip_end_ms, interrupted, audio, observed, key)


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
        last_tick = 0
        for turn in timeline.turns:
            start, end = turn.start_ms, turn.end_ms
            last_tick = max(last_tick, start or 0, end or 0, turn.clip_end_ms or 0)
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
        self.end_ms = timeline.call_end_ms if timeline.call_end_ms is not None else last_tick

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
