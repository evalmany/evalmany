"""Read a model's plain, Base64 and hexadecimal evidence without losing the original answer."""

from __future__ import annotations

import re
from base64 import b64decode

_RUN = re.compile(r"[A-Za-z0-9+/=]+(?:[\r\n]+[A-Za-z0-9+/=]+)*")
_LINE_BREAK = re.compile(r"[\r\n]")
_HEX = re.compile(r"[0-9A-Fa-f]+")
_BASE64 = re.compile(r"[A-Za-z0-9+/]{16,}={0,2}")
_C0_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
_ASCII_LETTER = re.compile(r"[A-Za-z]")


def _hex_bytes(run: str) -> bytes | None:
    if len(run) % 2 or not _HEX.fullmatch(run):
        return None
    return bytes.fromhex(run)


def _base64_bytes(run: str) -> bytes | None:
    tail = len(run) % 4
    if tail == 1 or (tail and run.endswith("=")) or not _BASE64.fullmatch(run):
        return None
    return b64decode(run + "=" * (-tail % 4))


_FORMATS = (("hex", _hex_bytes), ("Base64", _base64_bytes))


def decode_answer(text: str) -> str:
    """Keep the answer and append readable UTF-8 decoded from its Base64 and hex runs."""
    parts = [text]
    for match in _RUN.finditer(text):
        run = match[0]
        if len(run) < 16:
            continue
        joined = _LINE_BREAK.sub("", run)
        if len(joined) < 16:
            continue
        digits_only = joined.isdigit()
        for label, read in _FORMATS:
            data = read(joined)
            if data is None:
                continue
            try:
                decoded = data.decode("utf-8")
            except UnicodeDecodeError:
                continue
            if _C0_CONTROL.search(decoded) or (digits_only and not _ASCII_LETTER.search(decoded)):
                continue
            parts.append(f"\n\nDecoded from {label}:\n{decoded}")
    return "".join(parts)
