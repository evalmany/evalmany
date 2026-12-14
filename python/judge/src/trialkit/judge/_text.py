"""Rules for judge-owned text (nonblank, well-formed Unicode) and free text in evidence."""

import re

from trialkit.core.adapter import misuse
from trialkit.core.util import describe_value, trim_text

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


def nonblank_text(who: str, option: str, value: object) -> str:
    """An option that is text: nonblank (ECMAScript whitespace) and well-formed.

    A value that is not text is misuse.
    """
    if not isinstance(value, str) or not trim_text(value):
        raise misuse(
            TypeError(f"{who}: {option} must be a nonblank string, got {describe_value(value)}")
        )
    check_well_formed(f"{who}: {option}", value)
    return value


def escape_surrogates(text: str) -> str:
    """JSON.stringify escapes lone surrogates while keeping other Unicode text."""
    return _SURROGATE.sub(lambda match: f"\\u{ord(match.group()):04x}", text)


def text_encoder_text(text: str) -> str:
    """TextEncoder replaces a lone surrogate by U+FFFD before UTF-8 encoding."""
    return _SURROGATE.sub("\ufffd", text)
