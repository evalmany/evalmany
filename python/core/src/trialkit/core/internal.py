"""Helpers that the trialkit packages share: same version only, no compatibility promise.

`trialkit-scorers`, `trialkit-judge`, `trialkit-cases`, `trialkit-report-mlflow` and
`pytest-trialkit` import these from here instead of keeping a private copy each. A new release may
change or remove any of them without notice, and the packages require the same release of
`trialkit-core`. Do not import this module in your own code: `trialkit.core.util` has the helpers
that are for custom scorers. TypeScript separates these helpers in `@trialkit/core/internal`.
"""

from trialkit.core._jsontext import js_number, nests_too_deep, utf16_order, whole_number
from trialkit.core._spans import validate_spans
from trialkit.core._util import (
    MAX_CASE_FILE_DEPTH,
    call_in_thread,
    case_row,
    case_row_too_deep,
    check_paths,
    retrieve_exception,
)

__all__ = [
    "MAX_CASE_FILE_DEPTH",
    "call_in_thread",
    "case_row",
    "case_row_too_deep",
    "check_paths",
    "js_number",
    "nests_too_deep",
    "retrieve_exception",
    "utf16_order",
    "validate_spans",
    "whole_number",
]
