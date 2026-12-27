"""Unicode 17.0.0 default lowercase, independent of the interpreter's Unicode version."""

from __future__ import annotations

from bisect import bisect_right
from typing import TypeVar

from ._lowercase_data import CASED, EXPANDED, IGNORABLE, LOWER

_Range = TypeVar("_Range", bound=tuple[int, ...])
_SIGMA = 0x03A3


def _find(table: tuple[_Range, ...], point: int) -> _Range | None:
    # Find the last range whose start is at or below point, including an exact start.
    index = bisect_right(table, (point, 0x110000)) - 1
    if index >= 0 and point <= table[index][1]:
        return table[index]
    return None


def _followed_by_cased(text: str, start: int) -> bool:
    for index in range(start, len(text)):
        point = ord(text[index])
        if _find(IGNORABLE, point) is None:
            return _find(CASED, point) is not None
    return False


def _replacement(point: int) -> str | None:
    if point < 0x80:
        return chr(point + 0x20) if 0x41 <= point <= 0x5A else None
    row = _find(LOWER, point)
    if row is not None and (point - row[0]) % row[2] == 0:
        return chr(point + row[3])
    return EXPANDED.get(point)


def lowercase(text: str) -> str:
    """Apply default lowercase; the forward sigma scans cannot overlap."""
    contextual = "\u03a3" in text
    preceding_cased = False
    unchanged = 0
    pieces: list[str] | None = None
    for index, character in enumerate(text):
        point = ord(character)
        replacement = (
            "\u03c2"
            if point == _SIGMA and preceding_cased and not _followed_by_cased(text, index + 1)
            else _replacement(point)
        )
        if replacement is not None:
            if pieces is None:
                pieces = []
            pieces.append(text[unchanged:index])
            pieces.append(replacement)
            unchanged = index + 1
        if contextual and _find(IGNORABLE, point) is None:
            preceding_cased = _find(CASED, point) is not None
    if pieces is None:
        return text
    pieces.append(text[unchanged:])
    return "".join(pieces)
