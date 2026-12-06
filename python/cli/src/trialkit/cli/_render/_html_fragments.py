"""Escaping and the byte limit for HTML view fragments."""

from collections.abc import Iterable
from html import escape

from trialkit.cli._render.limits import utf8_length

HTML_BYTES = 10 * 1024 * 1024


class HtmlLimitError(Exception):
    """Replace the report with the size notice."""


def escaped(text: str) -> str:
    # This apostrophe entity matches the TypeScript report.
    if len(text) > HTML_BYTES:
        raise HtmlLimitError
    return escape(text).replace("&#x27;", "&#39;")


def joined(parts: Iterable[str], limit: int = HTML_BYTES) -> str:
    fragments: list[str] = []
    for part in parts:
        limit -= utf8_length(part)
        if limit < 0:
            raise HtmlLimitError
        fragments.append(part)
    return "".join(fragments)
