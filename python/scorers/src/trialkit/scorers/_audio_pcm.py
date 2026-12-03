"""Decode in-memory PCM and prepare scorer snapshots."""

from __future__ import annotations

import struct
from dataclasses import dataclass
from typing import Literal

from trialkit.core.adapter import misuse

MAX_BYTES = 8 * 1024 * 1024
_MAX_SAMPLE_RATE_HZ = 192_000
_RIFF = struct.Struct("<4sI4s")
_CHUNK = struct.Struct("<4sI")
_FMT = struct.Struct("<HHIIHH")


@dataclass(frozen=True, slots=True, kw_only=True)
class Pcm16:
    """Signed little-endian samples, interleaved left then right for stereo."""

    pcm: bytes | memoryview
    sample_rate_hz: int
    channels: Literal[1, 2]


def integer(value: object, minimum: int, maximum: int) -> int | None:
    if type(value) is int and minimum <= value <= maximum:
        return value
    if type(value) is float and minimum <= value <= maximum and value.is_integer():
        return int(value)
    return None


def _byte_view(value: object) -> memoryview:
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


def _channels_of(value: object) -> Literal[1, 2]:
    channels = integer(value, 1, 2)
    if channels == 1:
        return 1
    if channels == 2:
        return 2
    raise misuse(ValueError("audio: channels must be 1 or 2"))


def _rate_of(value: object) -> int:
    rate = integer(value, 1, _MAX_SAMPLE_RATE_HZ)
    if rate is None:
        raise misuse(ValueError("audio: sample_rate_hz must be an integer from 1 to 192000"))
    return rate


def _check_frames(size: int, channels: int) -> None:
    if not size or size % (channels * 2):
        raise misuse(ValueError("audio: PCM must contain one or more complete frames"))


def _wav_format(view: memoryview, offset: int, size: int) -> tuple[Literal[1, 2], int]:
    if size < _FMT.size:
        raise misuse(ValueError("WAV: fmt must describe 16-bit PCM"))
    tag, n_channels, rate, byte_rate, block_align, bits = _FMT.unpack_from(view, offset)
    if tag != 1 or bits != 16:
        raise misuse(ValueError("WAV: fmt must describe 16-bit PCM"))
    channels = _channels_of(n_channels)
    sample_rate_hz = _rate_of(rate)
    frame_bytes = channels * 2
    if block_align != frame_bytes or byte_rate != sample_rate_hz * frame_bytes:
        raise misuse(ValueError("WAV: block alignment and byte rate must match the PCM format"))
    return channels, sample_rate_hz


def parse_wav(data: bytes | memoryview) -> Pcm16:
    """Decode an in-memory RIFF/WAVE PCM16 byte view without copying its audio."""
    return _parse_wav(_byte_view(data))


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
            _check_frames(size, fmt[0])
            pcm = view[start:end]
    if fmt is None or pcm is None:
        raise misuse(ValueError("WAV: expected one fmt chunk and one data chunk"))
    return Pcm16(pcm=pcm, channels=fmt[0], sample_rate_hz=fmt[1])


@dataclass(slots=True)
class ByteBudget:
    remaining: int = MAX_BYTES

    def _reserve(self, view: memoryview) -> None:
        self.remaining -= len(view)
        if self.remaining < 0:
            raise misuse(ValueError("audio: use at most 8 MiB of input bytes per score"))

    def decode(self, value: object) -> Pcm16:
        if not isinstance(value, Pcm16):
            view = _byte_view(value)
            self._reserve(view)
            return _parse_wav(view if type(value) is bytes else memoryview(view.tobytes()))
        channels = _channels_of(value.channels)
        rate = _rate_of(value.sample_rate_hz)
        pcm = value.pcm
        view = _byte_view(pcm)
        self._reserve(view)
        _check_frames(len(view), channels)
        return Pcm16(
            pcm=pcm if type(pcm) is bytes else view.tobytes(),
            channels=channels,
            sample_rate_hz=rate,
        )
