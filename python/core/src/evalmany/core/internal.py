"""Helpers that the evalmany packages share: same version only, no compatibility promise.

`evalmany-scorers`, `evalmany-judge`, `evalmany-cases`, `evalmany-redteam`,
`evalmany-report-mlflow`, `evalmany-report-otel`, `evalmany` (the command line) and
`pytest-evalmany` import these from here instead of keeping a private copy each. A new release
may change or remove any of them without notice, and the packages require the same release of
`evalmany-core`. Do not import this module in your own code: `evalmany.core.util` has the helpers
that are for custom scorers. TypeScript separates these helpers in `@evalmany/core/internal`.
"""

from evalmany.core._audio_model import (
    MAX_PCM_BYTES,
    MAX_SPEECH_SEGMENTS,
    audio_integer,
    check_pcm_frames,
    pcm_byte_view,
    pcm_duration_ms,
    pcm_format,
    read_pcm16,
    speech_segments_of,
)
from evalmany.core._context import TrialContext
from evalmany.core._diagnostic import redact_diagnostic, redact_error
from evalmany.core._discover import discover_jsonl_files
from evalmany.core._embedding_vectors import is_embedding_sequence, read_embedding_vectors
from evalmany.core._errors import is_misuse
from evalmany.core._json_syntax import valid_json_syntax
from evalmany.core._jsonl import parse_json_line, read_json_int
from evalmany.core._jsontext import (
    is_well_formed,
    javascript_items,
    join_surrogate_pairs,
    js_number,
    json_problem,
    json_text,
    nests_too_deep,
    utf16_order,
    whole_number,
)
from evalmany.core._logs import MAX_LOG_BYTES
from evalmany.core._model_usage import (
    MeteredResponseError,
    finite_number,
    read_port_usage,
    record_reply_usage,
)
from evalmany.core._score import parse_score
from evalmany.core._spans import validate_spans
from evalmany.core._time import parse_time
from evalmany.core._trial import _copy_input as copy_input
from evalmany.core._util import (
    MAX_CASE_FILE_DEPTH,
    call_function,
    call_in_thread,
    case_row,
    case_row_too_deep,
    check_paths,
    plain_result,
    require_plain_function,
    retrieve_exception,
)
from evalmany.core.stats import _PassRateCounts as PassRateCounts


def check_trial_dispatch(ctx: TrialContext) -> None:
    """Raise cancellation before starting a callback in a stopped or expired trial."""
    ctx._check_dispatch()


__all__ = [
    "MAX_CASE_FILE_DEPTH",
    "MAX_LOG_BYTES",
    "MAX_PCM_BYTES",
    "MAX_SPEECH_SEGMENTS",
    "MeteredResponseError",
    "PassRateCounts",
    "audio_integer",
    "call_function",
    "call_in_thread",
    "case_row",
    "case_row_too_deep",
    "check_paths",
    "check_pcm_frames",
    "check_trial_dispatch",
    "copy_input",
    "discover_jsonl_files",
    "finite_number",
    "is_embedding_sequence",
    "is_misuse",
    "is_well_formed",
    "javascript_items",
    "join_surrogate_pairs",
    "js_number",
    "json_problem",
    "json_text",
    "nests_too_deep",
    "parse_json_line",
    "parse_score",
    "parse_time",
    "pcm_byte_view",
    "pcm_duration_ms",
    "pcm_format",
    "plain_result",
    "read_embedding_vectors",
    "read_json_int",
    "read_pcm16",
    "read_port_usage",
    "record_reply_usage",
    "redact_diagnostic",
    "redact_error",
    "require_plain_function",
    "retrieve_exception",
    "speech_segments_of",
    "utf16_order",
    "valid_json_syntax",
    "validate_spans",
    "whole_number",
]
