"""Unicode rules for judge-owned text and free text in evidence."""

import re

from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value

# Python represents a valid pair as one code point. Every surrogate here is lone.
_SURROGATE = re.compile(r"[\ud800-\udfff]")


def is_well_formed(text: str) -> bool:
    return _SURROGATE.search(text) is None


def check_well_formed(option: str, text: str) -> None:
    if not is_well_formed(text):
        raise misuse(
            TypeError(
                f"{option} must be a string without a lone surrogate, got {describe_value(text)}"
            )
        )


def escape_surrogates(text: str) -> str:
    """JSON.stringify escapes lone surrogates while keeping other Unicode text."""
    return _SURROGATE.sub(lambda match: f"\\u{ord(match.group()):04x}", text)


def text_encoder_text(text: str) -> str:
    """TextEncoder replaces a lone surrogate by U+FFFD before UTF-8 encoding."""
    return _SURROGATE.sub("\ufffd", text)
