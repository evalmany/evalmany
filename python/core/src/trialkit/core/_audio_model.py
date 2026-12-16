"""App-owned transcription and audio embedding ports."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Literal, Protocol, TypedDict, cast

from trialkit.core._errors import misuse
from trialkit.core._jsontext import describe_value
from trialkit.core._results import TokenUsage
from trialkit.core._util import call_function, trim_text

MAX_PCM_BYTES = 8 * 1024 * 1024
MAX_SPEECH_SEGMENTS = 4096


@dataclass(frozen=True, slots=True, kw_only=True)
class Pcm16:
    """Signed little-endian PCM16 samples, interleaved left then right for stereo."""

    pcm: bytes | memoryview
    sample_rate_hz: int
    channels: Literal[1, 2]


class SpeechSegment(TypedDict):
    """A half-open speech interval on the specified millisecond clock."""

    start_ms: int
    end_ms: int


@dataclass(frozen=True, slots=True)
class TranscriptionReply:
    """Text, optional clip-relative speech segments, and optional usage."""

    text: str
    segments: list[SpeechSegment] | tuple[SpeechSegment, ...] | None = None
    usage: TokenUsage | None = None


class TranscriptionClient(Protocol):
    """An app-owned transcription model for single-speaker PCM16."""

    @property
    def id(self) -> str: ...

    async def transcribe(self, clip: Pcm16, /) -> TranscriptionReply: ...


@dataclass(frozen=True, slots=True)
class AudioEmbeddingReply:
    """One voice vector per clip in input order, with optional usage for the batch."""

    vectors: Sequence[Sequence[float]]
    usage: TokenUsage | None = None


class AudioEmbeddingClient(Protocol):
    """An app-owned voice embedding model for single-speaker PCM16 clips."""

    @property
    def id(self) -> str: ...

    async def embed(self, clips: Sequence[Pcm16], /) -> AudioEmbeddingReply: ...


_Transcribe = Callable[[Pcm16], TranscriptionReply | Awaitable[TranscriptionReply]]
_Embed = Callable[[Sequence[Pcm16]], AudioEmbeddingReply | Awaitable[AudioEmbeddingReply]]


@dataclass(frozen=True, slots=True)
class _FunctionTranscription:
    id: str
    call: _Transcribe = field(repr=False)

    async def transcribe(self, clip: Pcm16, /) -> TranscriptionReply:
        reply: TranscriptionReply = await call_function(self.call, clip)
        return reply


@dataclass(frozen=True, slots=True)
class _FunctionAudioEmbedding:
    id: str
    call: _Embed = field(repr=False)

    async def embed(self, clips: Sequence[Pcm16], /) -> AudioEmbeddingReply:
        reply: AudioEmbeddingReply = await call_function(self.call, clips)
        return reply


def _check_function(id_: object, callback: object, name: str, method: str) -> None:
    if not isinstance(id_, str) or not trim_text(id_):
        raise misuse(TypeError(f"{name}: id must be a nonblank string, got {describe_value(id_)}"))
    if not callable(callback):
        raise misuse(
            TypeError(f"{name}: {method} must be a function, got {describe_value(callback)}")
        )


def from_transcription_function(id: str, transcribe: _Transcribe) -> TranscriptionClient:
    """Adapt a synchronous or asynchronous function to the transcription port."""
    _check_function(id, transcribe, "from_transcription_function", "transcribe")
    return _FunctionTranscription(id, transcribe)


def from_audio_embedding_function(id: str, embed: _Embed) -> AudioEmbeddingClient:
    """Adapt a synchronous or asynchronous function to the audio embedding port."""
    _check_function(id, embed, "from_audio_embedding_function", "embed")
    return _FunctionAudioEmbedding(id, embed)


def audio_integer(value: object, minimum: int, maximum: int) -> int | None:
    """Read a built-in int or integral float within the inclusive bounds, or return None."""
    if type(value) is int and minimum <= value <= maximum:
        return value
    if type(value) is float and minimum <= value <= maximum and value.is_integer():
        return int(value)
    return None


def pcm_byte_view(value: object) -> memoryview:
    """Read a contiguous unsigned-byte view without copying the payload."""
    if isinstance(value, bytes):
        return memoryview(value)
    if isinstance(value, memoryview):
        try:
            view = memoryview(value)
            if view.ndim == 1 and view.c_contiguous and view.format == "B":
                return view
        except ValueError as error:
            raise misuse(
                ValueError("audio: use a memoryview that has not been released")
            ) from error
    raise misuse(ValueError("audio: use bytes or a contiguous unsigned-byte memoryview"))


def pcm_format(channels: object, sample_rate_hz: object) -> tuple[Literal[1, 2], int]:
    """Validate the channel count and sample rate, then return them as integers."""
    count = audio_integer(channels, 1, 2)
    if count not in (1, 2):
        raise misuse(ValueError("audio: channels must be 1 or 2"))
    rate = audio_integer(sample_rate_hz, 1, 192_000)
    if rate is None:
        raise misuse(ValueError("audio: sample_rate_hz must be an integer from 1 to 192000"))
    return cast(Literal[1, 2], count), rate


def check_pcm_frames(size: int, channels: int) -> None:
    """Reject an empty payload or one that ends in the middle of a PCM16 frame."""
    if not size or size % (channels * 2):
        raise misuse(ValueError("audio: PCM must contain one or more complete frames"))


def read_pcm16(value: object) -> Pcm16:
    """Validate an in-memory PCM16 clip without copying its samples."""
    if not isinstance(value, Pcm16):
        raise misuse(ValueError("audio: use a Pcm16 clip"))
    channels, rate = pcm_format(value.channels, value.sample_rate_hz)
    pcm = value.pcm if type(value.pcm) is bytes else pcm_byte_view(value.pcm)
    if len(pcm) > MAX_PCM_BYTES:
        raise misuse(ValueError("audio: use at most 8 MiB of PCM"))
    check_pcm_frames(len(pcm), channels)
    return Pcm16(pcm=pcm, channels=channels, sample_rate_hz=rate)


def pcm_duration_ms(clip: Pcm16) -> int:
    """Return the clip duration rounded up to a whole millisecond."""
    frames = len(clip.pcm) // (2 * clip.channels)
    rate = clip.sample_rate_hz
    return (frames * 1000 + rate - 1) // rate


def speech_segments_of(
    value: object, low: int, high: int, invalid: Callable[[str], Exception]
) -> list[SpeechSegment]:
    """Snapshot timestamps and merge overlaps before measuring intersections."""
    if not isinstance(value, (list, tuple)) or len(value) > MAX_SPEECH_SEGMENTS:
        raise invalid(
            f"segments must be a list or tuple of at most {MAX_SPEECH_SEGMENTS} intervals"
        )
    segments: list[SpeechSegment] = []
    previous = low
    for span in value:
        start = (
            audio_integer(span.get("start_ms"), previous, high) if isinstance(span, dict) else None
        )
        end = audio_integer(span.get("end_ms"), start + 1, high) if start is not None else None
        if start is None or end is None:
            raise invalid("segments must have ordered safe integer times within the audio bounds")
        previous = start
        last = segments[-1] if segments else None
        if last is not None and start < last["end_ms"]:
            last["end_ms"] = max(last["end_ms"], end)
        else:
            segments.append(SpeechSegment(start_ms=start, end_ms=end))
    return segments
