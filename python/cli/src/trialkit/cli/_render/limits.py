"""How much of a history the reports show: the caps of the Markdown report, and how a long recorded
text is cut. `packages/cli/src/render/limits.ts` has the same numbers, and the package README states
them.
"""

from __future__ import annotations

# The Markdown report and the trace evidence in it, for `$GITHUB_STEP_SUMMARY` or a comment.
MARKDOWN_BYTES = 64 * 1024
# The spans, and the logs, of one trial that the Markdown report lists.
MARKDOWN_TRACE_ROWS = 20
# Per series of a report, or per eval of a comparison: the flips that get a table row.
MAX_FLIP_ROWS = 20
# A longer recorded text shows its start, and `…`.
_PREVIEW_CHARS = 300
# The HTML report writes these characters as entities; the cut of a long line counts those bytes.
_ESCAPED_BYTES = {"&": 5, "<": 4, ">": 4, '"': 6, "'": 5}


def utf8_length(text: str) -> int:
    """The bytes of the text in UTF-8, as `TextEncoder` writes them. A lone surrogate takes the
    three bytes of U+FFFD, which `TextEncoder` writes for it."""
    return len(text.encode("utf-8", "surrogatepass"))


def short_text(text: str) -> str:
    """The text, or the first 300 characters of a text with more, and `…`."""
    return text if len(text) <= _PREVIEW_CHARS else f"{text[:_PREVIEW_CHARS]}…"


def bounded(text: str, max_bytes: int) -> str:
    """The longest start of the text whose escaped bytes fit in `max_bytes`, so that the growth of
    markup cannot evade the limit."""
    used = 0
    for end, char in enumerate(text):
        used += _ESCAPED_BYTES.get(char) or utf8_length(char)
        if used > max_bytes:
            return text[:end]
    return text
