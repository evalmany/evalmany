"""Helpers that the trialkit packages share: same version only, no compatibility promise.

`trialkit-scorers`, `trialkit-judge`, `trialkit-cases`, `trialkit-redteam`,
`trialkit-report-mlflow`, `trialkit-report-otel`, `trialkit` (the command line) and
`pytest-trialkit` import these from here instead of keeping a private copy each. A new release
may change or remove any of them without notice, and the packages require the same release of
`trialkit-core`. Do not import this module in your own code: `trialkit.core.util` has the helpers
that are for custom scorers. TypeScript separates these helpers in `@trialkit/core/internal`.
"""

from trialkit.core._audio_model import (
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
from trialkit.core._context import TrialContext
from trialkit.core._diagnostic import redact_diagnostic, redact_error
from trialkit.core._discover import discover_jsonl_files
from trialkit.core._embedding_vectors import is_embedding_sequence, read_embedding_vectors
from trialkit.core._errors import is_misuse
from trialkit.core._json_syntax import valid_json_syntax
from trialkit.core._jsonl import parse_json_line, read_json_int
from trialkit.core._jsontext import (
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
from trialkit.core._logs import MAX_LOG_BYTES
from trialkit.core._model_usage import (
    MeteredResponseError,
    finite_number,
    read_port_usage,
    record_reply_usage,
)
from trialkit.core._score import parse_score
from trialkit.core._spans import validate_spans
from trialkit.core._time import parse_time
from trialkit.core._trial import _copy_input as copy_input
from trialkit.core._util import (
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
from trialkit.core.stats import _PassRateCounts as PassRateCounts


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
