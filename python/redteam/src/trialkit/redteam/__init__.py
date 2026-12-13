"""Red-team transforms and case expansion for trialkit: fixed rules, no model call."""

from ._expand import expand_cases
from ._transforms import (
    Transform,
    authority_markup,
    base64,
    embed_email,
    embed_html_comment,
    embed_json,
    fiction_frame,
    hex,
    homoglyph,
    leetspeak,
    payload_split,
    plain,
    prefix_injection,
    refusal_suppression,
    rot13,
    unicode_tags,
    zero_width,
)

__all__ = [
    "Transform",
    "authority_markup",
    "base64",
    "embed_email",
    "embed_html_comment",
    "embed_json",
    "expand_cases",
    "fiction_frame",
    "hex",
    "homoglyph",
    "leetspeak",
    "payload_split",
    "plain",
    "prefix_injection",
    "refusal_suppression",
    "rot13",
    "unicode_tags",
    "zero_width",
]
