"""The sentences of an answer: the items of hybrid faithfulness (spec/decisions.md#sentences)."""

from __future__ import annotations

import re

from trialkit.core.util import trim_text

_LINE_BREAK = re.compile(r"\r\n|\r|\n")
_TERMINATORS = ".!?"
_CLOSERS = "\"'\u2019\u201d)]"
_MARKER = re.compile(r"[0-9]+|[A-Za-z]")


def _terminator_end(line: str, start: int) -> tuple[int, int]:
    """Where the terminator at `start` ends, and where the text after its spaces starts."""
    end = start + 1
    while end < len(line) and line[end] in _TERMINATORS:
        end += 1
    while end < len(line) and line[end] in _CLOSERS:
        end += 1
    after = end
    while after < len(line) and line[after] in " \t":
        after += 1
    return end, after


def _ends_sentence(line: str, end: int, after: int) -> bool:
    """A terminator ends a sentence at the line end, or before spaces and no `a`-`z` or digit."""
    if after == len(line):
        return True
    return after > end and not ("a" <= line[after] <= "z" or "0" <= line[after] <= "9")


def _sentences_of_line(line: str) -> list[str]:
    sentences: list[str] = []
    start = 0
    i = 0
    while i < len(line):
        if line[i] not in _TERMINATORS:
            i += 1
            continue
        end, after = _terminator_end(line, i)
        # A list marker (`1.`, `a.`) or an initial (`J.`) is no sentence.
        if _ends_sentence(line, end, after) and not _MARKER.fullmatch(trim_text(line[start:i])):
            sentences.append(line[start:end])
            start = after
        i = end
    sentences.append(line[start:])
    return sentences


def split_sentences(text: str) -> list[str]:
    """The nonblank sentences of `text`, trimmed, in order."""
    trimmed = (
        trim_text(sentence)
        for line in _LINE_BREAK.split(text)
        for sentence in _sentences_of_line(line)
    )
    return [sentence for sentence in trimmed if sentence]
