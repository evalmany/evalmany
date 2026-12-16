"""The OpenAI-compatible transcription port, with reproducible multipart bytes."""

from __future__ import annotations

import asyncio
import struct
from collections.abc import Callable
from dataclasses import dataclass, replace
from hashlib import sha256
from math import ceil, floor

from trialkit.core import InfrastructureError, Pcm16, SpeechSegment, TranscriptionReply
from trialkit.core.internal import (
    MAX_SPEECH_SEGMENTS,
    MeteredResponseError,
    finite_number,
    pcm_duration_ms,
    read_pcm16,
    speech_segments_of,
)

from ._dialects import _tokens
from ._http import Transport
from ._reply import reply_unreadable


@dataclass(frozen=True, slots=True)
class OpenAITranscription:
    id: str
    model: str
    transport: Transport

    async def transcribe(self, value: Pcm16, /) -> TranscriptionReply:
        task = asyncio.current_task()
        if task is not None and task.cancelling():
            raise asyncio.CancelledError
        clip = read_pcm16(value)
        body, content_type = _multipart(clip, self.model)
        transport = replace(
            self.transport, headers={**self.transport.headers, "Content-Type": content_type}
        )
        raw = await transport.post(body)
        if task is not None and task.cancelling():
            raise asyncio.CancelledError
        return _reply(raw, self.id, pcm_duration_ms(clip))


def _multipart(clip: Pcm16, raw_model: str) -> tuple[bytes, str]:
    # UTF-8 encode a well-formed view of the model as TextEncoder does in Fetch.
    model = raw_model.encode("utf-16-le", errors="surrogatepass").decode(
        "utf-16-le", errors="replace"
    )
    pcm = clip.pcm
    prefix = f"trialkit-{sha256(pcm).hexdigest()[:32]}"
    boundary = prefix
    suffix = 1
    while boundary in model or _contains(pcm, boundary.encode()):
        boundary = f"{prefix}-{suffix}"
        suffix += 1
    head = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n{model}\r\n'
        f'--{boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n'
        "\r\nverbose_json\r\n"
        f'--{boundary}\r\nContent-Disposition: form-data; name="timestamp_granularities[]"\r\n'
        "\r\nsegment\r\n"
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\n'
        "Content-Type: audio/wav\r\n\r\n"
    ).encode()
    tail = f"\r\n--{boundary}--\r\n".encode()
    frame_bytes = 2 * clip.channels
    wav = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        len(pcm) + 36,
        b"WAVE",
        b"fmt ",
        16,
        1,
        clip.channels,
        clip.sample_rate_hz,
        clip.sample_rate_hz * frame_bytes,
        frame_bytes,
        16,
        b"data",
        len(pcm),
    )
    return b"".join((head, wav, pcm, tail)), f"multipart/form-data; boundary={boundary}"


def _contains(pcm: bytes | memoryview, marker: bytes) -> bool:
    if isinstance(pcm, bytes):
        return marker in pcm
    for at, value in enumerate(pcm):
        if value == marker[0] and pcm[at : at + len(marker)] == marker:
            return True
    return False


def _wire_milliseconds(seconds: int | float) -> float:
    milliseconds = seconds * 1000.0
    nearest = round(milliseconds, 0)
    return nearest if abs(milliseconds - nearest) <= 1e-6 else milliseconds


def _wire_segments(
    value: object, duration_ms: int, invalid: Callable[[str], InfrastructureError]
) -> list[SpeechSegment]:
    if not isinstance(value, list) or len(value) > MAX_SPEECH_SEGMENTS:
        raise invalid(f"segments must be an array of at most {MAX_SPEECH_SEGMENTS} intervals")
    segments: list[SpeechSegment] = []
    for row in value:
        start = row.get("start") if isinstance(row, dict) else None
        end = row.get("end") if isinstance(row, dict) else None
        if not finite_number(start) or not finite_number(end) or not 0 <= start <= end:
            raise invalid("segments must have finite, ordered seconds within the clip")
        end_ms = _wire_milliseconds(end)
        if end_ms > duration_ms:
            raise invalid("segments must end within the clip")
        if start != end:
            first, last = floor(_wire_milliseconds(start)), ceil(end_ms)
            if first < last:
                segments.append(SpeechSegment(start_ms=first, end_ms=last))
    return speech_segments_of(segments, 0, duration_ms, invalid)


def _reply(raw: object, id_: str, duration_ms: int) -> TranscriptionReply:
    envelope = raw if isinstance(raw, dict) else {}
    reported = envelope.get("usage")
    tokens = (
        _tokens(
            input_tokens=reported.get("input_tokens"),
            output_tokens=reported.get("output_tokens"),
            cost=reported.get("cost"),
        )
        if isinstance(reported, dict)
        else None
    )

    def invalid(detail: str) -> InfrastructureError:
        return reply_unreadable(id_, detail)

    try:
        if envelope.get("error") is not None:
            raise invalid("provider error")
        if envelope.get("refusal") is not None:
            raise invalid("provider refused transcription")
        if envelope.get("status") not in (None, "completed") or envelope.get(
            "finish_reason"
        ) not in (None, "stop"):
            raise invalid("provider returned an incomplete transcription")
        text = envelope.get("text")
        if not isinstance(text, str):
            raise invalid("text must be a string")
        return TranscriptionReply(
            text, _wire_segments(envelope.get("segments"), duration_ms, invalid), tokens
        )
    except InfrastructureError as error:
        if tokens is None:
            raise
        raise MeteredResponseError(str(error), tokens) from error
