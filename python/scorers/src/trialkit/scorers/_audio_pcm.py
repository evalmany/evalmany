"""Decode in-memory PCM and prepare scorer snapshots."""

from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import Literal

from trialkit.core import Pcm16
from trialkit.core.adapter import misuse
from trialkit.core.internal import (
    MAX_PCM_BYTES,
    check_pcm_frames,
    pcm_byte_view,
    pcm_format,
    read_pcm16,
)

MAX_BYTES = MAX_PCM_BYTES
_RIFF = struct.Struct("<4sI4s")
_CHUNK = struct.Struct("<4sI")
_FMT = struct.Struct("<HHIIHH")


def _wav_format(view: memoryview, offset: int, size: int) -> tuple[Literal[1, 2], int]:
    if size < _FMT.size:
        raise misuse(ValueError("WAV: fmt must describe 16-bit PCM"))
    tag, n_channels, rate, byte_rate, block_align, bits = _FMT.unpack_from(view, offset)
    if tag != 1 or bits != 16:
        raise misuse(ValueError("WAV: fmt must describe 16-bit PCM"))
    channels, sample_rate_hz = pcm_format(n_channels, rate)
    frame_bytes = channels * 2
    if block_align != frame_bytes or byte_rate != sample_rate_hz * frame_bytes:
        raise misuse(ValueError("WAV: block alignment and byte rate must match the PCM format"))
    return channels, sample_rate_hz


def parse_wav(data: bytes | memoryview) -> Pcm16:
    """Decode an in-memory RIFF/WAVE PCM16 byte view without copying its audio."""
    return _parse_wav(pcm_byte_view(data))


def _parse_wav(view: memoryview) -> Pcm16:
    if not 12 <= len(view) <= MAX_BYTES:
        raise misuse(ValueError("WAV: expected 12 bytes to 8 MiB of RIFF/WAVE data"))
    riff, size, wave = _RIFF.unpack_from(view)
    if riff != b"RIFF" or wave != b"WAVE":
        raise misuse(ValueError("WAV: expected a RIFF/WAVE header"))
    if size + 8 != len(view):
        raise misuse(ValueError("WAV: RIFF size must match the supplied byte view"))

    fmt: tuple[Literal[1, 2], int] | None = None
    pcm: memoryview | None = None
    offset = 12
    while offset < len(view):
        if len(view) - offset < _CHUNK.size:
            raise misuse(ValueError("WAV: truncated chunk header"))
        tag, size = _CHUNK.unpack_from(view, offset)
        start = offset + _CHUNK.size
        end = start + size
        offset = end + size % 2
        if offset > len(view):
            raise misuse(ValueError("WAV: truncated chunk payload or padding"))

        if tag == b"fmt ":
            if fmt is not None:
                raise misuse(ValueError("WAV: duplicate fmt chunk"))
            fmt = _wav_format(view, start, size)
        elif tag == b"data":
            if fmt is None:
                raise misuse(ValueError("WAV: fmt must precede data"))
            if pcm is not None:
                raise misuse(ValueError("WAV: duplicate data chunk"))
            check_pcm_frames(size, fmt[0])
            pcm = view[start:end]
    if fmt is None or pcm is None:
        raise misuse(ValueError("WAV: expected one fmt chunk and one data chunk"))
    return Pcm16(pcm=pcm, channels=fmt[0], sample_rate_hz=fmt[1])


def digitally_silent(clip: Pcm16) -> bool:
    """Check that all samples on all channels are digital zero."""
    return not any(clip.pcm)


@dataclass(slots=True)
class ByteBudget:
    remaining: int = MAX_BYTES

    def _reserve(self, size: int) -> None:
        self.remaining -= size
        if self.remaining < 0:
            raise misuse(ValueError("audio: use at most 8 MiB of input bytes per score"))

    def decode(self, value: object) -> Pcm16:
        if not isinstance(value, Pcm16):
            view = pcm_byte_view(value)
            self._reserve(len(view))
            return _parse_wav(view if type(value) is bytes else memoryview(view.tobytes()))
        clip = read_pcm16(value)
        self._reserve(len(clip.pcm))
        if isinstance(clip.pcm, bytes):
            return clip
        return Pcm16(
            pcm=clip.pcm.tobytes(),
            channels=clip.channels,
            sample_rate_hz=clip.sample_rate_hz,
        )
