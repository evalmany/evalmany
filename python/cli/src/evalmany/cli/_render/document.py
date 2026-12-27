"""A small document: the same facts, written as plain text or as GitHub-flavored Markdown.

Blocks hold plain text. The writers escape it, so a case id or a label cannot add syntax. A text
table lines up by UTF-16 code units, and Markdown escapes and flattens line breaks as `spec/cli.md`
says, so the TypeScript command line writes the same bytes.
"""

from __future__ import annotations

import re
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import Literal, Protocol

from evalmany.cli._history.types import CaseOutcome, RateEstimate
from evalmany.cli._util import utf16_length

# The ECMAScript whitespace and line terminators (`\s`): not U+0085 or U+001C-U+001F, which Python's
# `str.strip` and `\s` count too.
_SPACE = (
    "\t\n\v\f\r \u00a0\u1680"
    + "".join(chr(code) for code in range(0x2000, 0x200B))
    + "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_LINE_BREAK = re.compile(f"[{re.escape(_SPACE)}]*[\r\n]+[{re.escape(_SPACE)}]*")
_SYNTAX = re.compile(r"[\\`*_\[\]<>|#~&]")
_RUN_OF_BACKTICKS = re.compile("`+")

Align = Literal["left", "right"]


@dataclass(frozen=True, slots=True)
class RateMark:
    rate: RateEstimate
    unit: Literal["cases", "trials"]
    cases: int
    trials: int


@dataclass(frozen=True, slots=True)
class RunMark:
    run_id: str


@dataclass(frozen=True, slots=True)
class OutcomeMark:
    outcome: CaseOutcome


@dataclass(frozen=True, slots=True)
class Span:
    """Text with a semantic mark for the output writer."""

    text: str
    mark: Literal["strong", "em", "code", "series"] | RateMark | RunMark | OutcomeMark


Inline = str | Span | Sequence[str | Span]


class TableRows(Protocol):
    def __len__(self) -> int: ...
    def __iter__(self) -> Iterator[Sequence[Inline]]: ...


@dataclass(frozen=True, slots=True)
class Heading:
    level: Literal[1, 2, 3]
    text: str


@dataclass(frozen=True, slots=True)
class Paragraph:
    text: Inline


@dataclass(frozen=True, slots=True)
class Bullets:
    items: Sequence[Inline]


@dataclass(frozen=True, slots=True)
class Table:
    header: Sequence[str]
    align: Sequence[Align]
    rows: TableRows


Block = Heading | Paragraph | Bullets | Table


def spans(text: Inline) -> Sequence[str | Span]:
    """The strings and spans of a text, in order."""
    if isinstance(text, str):
        return [text]
    if isinstance(text, Span):
        return [text]
    return text


def escape_markdown(text: str) -> str:
    """Escapes Markdown syntax and flattens line breaks."""
    return _LINE_BREAK.sub(" ", _SYNTAX.sub(lambda match: "\\" + match[0], text))


def write_markdown(blocks: Sequence[Block]) -> str:
    return "\n\n".join(_markdown_block(block) for block in blocks) + "\n"


def write_text(blocks: Sequence[Block]) -> str:
    return "\n\n".join(_text_block(block) for block in blocks) + "\n"


def _markdown_block(block: Block) -> str:
    if isinstance(block, Heading):
        return f"{'#' * (block.level + 1)} {escape_markdown(block.text)}"
    if isinstance(block, Paragraph):
        return _markdown_inline(block.text)
    if isinstance(block, Bullets):
        return "\n".join(f"- {_markdown_inline(item)}" for item in block.items)
    return "\n".join(
        [
            _markdown_row(block.header),
            _markdown_row(["--:" if align == "right" else ":--" for align in block.align]),
            *(_markdown_row(row) for row in block.rows),
        ]
    )


def _markdown_row(cells: Sequence[Inline]) -> str:
    """A table row. The alignment row passes `---` cells, which have nothing to escape."""
    return f"| {' | '.join(_markdown_inline(cell) for cell in cells)} |"


def _markdown_inline(text: Inline) -> str:
    parts: list[str] = []
    for part in spans(text):
        if isinstance(part, str):
            parts.append(escape_markdown(part))
        elif part.mark == "strong":
            parts.append(f"**{escape_markdown(part.text)}**")
        elif part.mark == "em":
            parts.append(f"_{escape_markdown(part.text)}_")
        elif part.mark == "code":
            parts.append(_code_span(part.text))
        else:
            parts.append(escape_markdown(part.text))
    return "".join(parts)


def _code_span(text: str) -> str:
    """A code span. Its delimiter is longer than any run of backticks in the text, and a pipe is
    escaped, which a table cell needs even inside a code span."""
    flat = _LINE_BREAK.sub(" ", text).replace("|", "\\|")
    longest = max((len(run) for run in _RUN_OF_BACKTICKS.findall(flat)), default=0)
    fence = "`" * (longest + 1)
    pad = " " if flat.startswith("`") or flat.endswith("`") else ""
    return f"{fence}{pad}{flat}{pad}{fence}"


def plain(text: Inline) -> str:
    """The text of a text, without its marks."""
    return "".join(part if isinstance(part, str) else part.text for part in spans(text))


def _text_block(block: Block) -> str:
    if isinstance(block, Heading):
        underline = "=" if block.level == 1 else "-"
        return f"{block.text}\n{underline * utf16_length(block.text)}"
    if isinstance(block, Paragraph):
        return plain(block.text)
    if isinstance(block, Bullets):
        return "\n".join(f"- {plain(item)}" for item in block.items)
    return _text_table(
        block.header, block.align, [[plain(cell) for cell in row] for row in block.rows]
    )


def _text_table(
    header: Sequence[str], align: Sequence[Align], rows: Sequence[Sequence[str]]
) -> str:
    """Columns that line up, with two spaces between them. A column is as wide as its widest cell
    in UTF-16 code units, and a line has no trailing whitespace."""
    widths = [
        max(
            utf16_length(cell),
            max(
                (utf16_length(row[column]) if column < len(row) else 0 for row in rows),
                default=0,
            ),
        )
        for column, cell in enumerate(header)
    ]

    def line(cells: Sequence[str]) -> str:
        padded = [
            _pad(cell, widths[column], right=align[column] == "right")
            for column, cell in enumerate(cells)
        ]
        return "  ".join(padded).rstrip(_SPACE)

    return "\n".join(
        [line(header), line(["-" * width for width in widths]), *(line(row) for row in rows)]
    )


def _pad(cell: str, width: int, *, right: bool) -> str:
    """The cell padded with spaces to `width` UTF-16 code units, as `padStart` and `padEnd` do."""
    padding = " " * max(0, width - utf16_length(cell))
    return padding + cell if right else cell + padding
