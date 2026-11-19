"""Helpers for custom scorers and other code that builds on trialkit.

They use only the standard library. `canonical_json` gives the same bytes as `canonicalJson` in
TypeScript. `trialkit.core` does not export them: import them from here. The helpers that the
trialkit packages share, with no compatibility promise, are in `trialkit.core.internal`.
"""

from trialkit.core._jsontext import describe_value
from trialkit.core._util import (
    canonical_json,
    error_message,
    is_plain_object,
    sha256_hex,
    trim_text,
)

__all__ = [
    "canonical_json",
    "describe_value",
    "error_message",
    "is_plain_object",
    "sha256_hex",
    "trim_text",
]
