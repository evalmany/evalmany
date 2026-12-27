"""Helpers for custom scorers and other code that builds on evalmany.

They use only the standard library. `canonical_json` gives the same bytes as `canonicalJson` in
TypeScript, and `score_interval` is `scoreInterval`. `to_fixed` is `Number.prototype.toFixed`.
`evalmany.core` does not export them: import them from here. The helpers that the evalmany packages
share, with no compatibility promise, are in `evalmany.core.internal`.
"""

from evalmany.core._jsontext import describe_value
from evalmany.core._util import (
    canonical_json,
    error_message,
    is_plain_object,
    sha256_hex,
    to_fixed,
    trim_text,
)
from evalmany.core.stats import score_interval

__all__ = [
    "canonical_json",
    "describe_value",
    "error_message",
    "is_plain_object",
    "score_interval",
    "sha256_hex",
    "to_fixed",
    "trim_text",
]
