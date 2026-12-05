"""The text and image parts of a vision request, and the one rule that reads them."""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from typing import Literal, Never, TypedDict

# A lone surrogate cannot be written as UTF-8.
LONE_SURROGATE = re.compile(r"[\ud800-\udfff]")
Invalid = Callable[[str, str], Never]


class TextPart(TypedDict):
    """Text in the ordered user parts."""

    type: Literal["text"]
    text: str


class ImagePart(TypedDict):
    """In-memory PNG or JPEG bytes in the ordered user parts."""

    type: Literal["image"]
    media_type: Literal["image/png", "image/jpeg"]
    bytes: bytes


VisionPart = TextPart | ImagePart


def _png_header(data: bytes) -> bool:
    return (
        len(data) >= 33
        and data.startswith(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR")
        and int.from_bytes(data[16:20], "big") != 0
        and int.from_bytes(data[20:24], "big") != 0
    )


def _jpeg_header(data: bytes) -> bool:
    if not data.startswith(b"\xff\xd8"):
        return False
    offset = 2
    while offset + 3 < len(data) and data[offset] == 0xFF:
        while offset < len(data) and data[offset] == 0xFF:
            offset += 1
        if offset + 3 > len(data):
            break
        marker = data[offset]
        offset += 1
        if marker in (0, 0xDA, 0xD9):
            break
        size = int.from_bytes(data[offset : offset + 2], "big")
        if size < 2 or offset + size > len(data):
            break
        # C4, C8 and CC are not frame headers.
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            return (
                size >= 8
                and int.from_bytes(data[offset + 3 : offset + 5], "big") != 0
                and int.from_bytes(data[offset + 5 : offset + 7], "big") != 0
            )
        offset += size
    return False


def image_part(raw: object, place: str, invalid: Invalid) -> ImagePart:
    if (
        not isinstance(raw, dict)
        or raw.get("type") != "image"
        or raw.keys() != {"type", "media_type", "bytes"}
    ):
        invalid(place, "an image part with type, media_type and bytes")
    media_type = raw["media_type"]
    if media_type not in ("image/png", "image/jpeg"):
        invalid(f"{place}.media_type", "image/png or image/jpeg")
    data = raw["bytes"]
    if not isinstance(data, bytes):
        invalid(f"{place}.bytes", "bytes")
    if not (_png_header(data) if media_type == "image/png" else _jpeg_header(data)):
        invalid(f"{place}.bytes", f"a matching {media_type} header with positive dimensions")
    return {"type": "image", "media_type": media_type, "bytes": data}


def _vision_part(raw: object, place: str, invalid: Invalid) -> VisionPart:
    """The text or image part that `raw` is, or `invalid(place, rule)` when it is neither."""
    if isinstance(raw, dict) and raw.get("type") == "text":
        text = raw.get("text")
        if (
            not isinstance(text, str)
            or LONE_SURROGATE.search(text)
            or raw.keys() != {"type", "text"}
        ):
            invalid(place, "a text part with type and Unicode text")
        return {"type": "text", "text": text}
    return image_part(raw, place, invalid)


def vision_parts(raw: object, place: str, invalid: Invalid) -> list[VisionPart]:
    """The ordered parts of `raw`, or `invalid(place, rule)` for the first that is not valid."""
    if not isinstance(raw, Sequence) or isinstance(raw, str | bytes | bytearray):
        invalid(place, "a sequence of text and image parts")
    return [_vision_part(part, f"{place}[{index}]", invalid) for index, part in enumerate(raw)]
