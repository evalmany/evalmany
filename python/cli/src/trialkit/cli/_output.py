"""UTF-8 output for every CLI command, independent of the stream's encoding."""

from __future__ import annotations

import re
from typing import TextIO


def _utf8_text(text: str) -> str:
    """Replace lone surrogates as Node's UTF-8 output does, retaining valid pairs."""
    if re.search(r"[\ud800-\udfff]", text):
        return text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
    return text


def _write(stream: TextIO, text: str) -> None:
    text = _utf8_text(text)
    if hasattr(stream, "buffer"):
        stream.flush()
        stream.buffer.write(text.encode("utf-8"))
        stream.buffer.flush()
    else:
        stream.write(text)
