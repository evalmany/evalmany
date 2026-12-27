"""Refuse TOML 1.1 additions, and dates and times, even when tomllib accepts them."""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import NoReturn

_INVALID = "invalid TOML document"
_DATE_AND_TIME = "TOML date and time values are not supported"
# TOML 1.1 lets a time leave out its seconds, alone or after a date.
_SHORT_TIME = re.compile(r"(?:[0-9]{4}-[0-9]{2}-[0-9]{2}[Tt ])?[0-9]{2}:[0-9]{2}(?![:0-9])")
# What a date or a time starts with, also when a number is out of range (`1979-02-31`).
_DATE_OR_TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{2}:[0-9]{2}:[0-9]{2}")


def assert_toml10(text: str, file: str) -> None:
    """Refuse TOML 1.1 additions, and a date or a time at the line where it starts.

    The parsers disagree on a date with a number out of range (`1979-02-31`), and they give no line
    for a value that they accept.
    """
    stack: list[tuple[str, bool]] = []

    def invalid(at: int, reason: str = _INVALID) -> NoReturn:
        line = text.count("\n", 0, at) + 1
        raise TypeError(f"{file}:{line}: {reason}")

    value = False  # True where a value may start: after `=`, and after `[` or `,` in an array.
    index = 0
    while index < len(text):
        character = text[index]
        top = stack[-1] if stack else None
        if character in "\"'":
            index = _string_end(text, index, invalid) - 1
            value = False
            if top is not None:
                stack[-1] = (top[0], False)
        elif character == "#":
            if top is not None and top[0] == "{":
                invalid(index)
            newline = text.find("\n", index)
            index = len(text) if newline < 0 else newline - 1
        elif character == "\n" and top is not None and top[0] == "{":
            invalid(index)
        elif character in "{[":
            stack.append((character, False))
            value = value and character == "["
        elif character in "}]":
            _close_container(stack, character, index, invalid)
            value = False
        elif character not in " \t\r\n":
            if value:
                _assert_value(text, index, invalid)
            value = character == "=" or (character == "," and top is not None and top[0] == "[")
            if top is not None:
                stack[-1] = (top[0], character == ",")
        index += 1


def _assert_value(text: str, index: int, invalid: Callable[[int, str], NoReturn]) -> None:
    if _SHORT_TIME.match(text, index):
        invalid(index, _INVALID)
    if _DATE_OR_TIME.match(text, index):
        invalid(index, _DATE_AND_TIME)


def _close_container(
    stack: list[tuple[str, bool]], character: str, index: int, invalid: Callable[[int], NoReturn]
) -> None:
    if character == "}" and stack and stack[-1][1]:
        invalid(index)
    if stack:
        stack.pop()
    if stack:
        stack[-1] = (stack[-1][0], False)


def _string_end(text: str, start: int, invalid: Callable[[int], NoReturn]) -> int:
    quote = text[start]
    multiline = text.startswith(quote * 3, start)
    index = start + (3 if multiline else 1)
    while index < len(text):
        character = text[index]
        if quote == '"' and character == "\\":
            if index + 1 < len(text) and text[index + 1] in "ex":
                invalid(index)
            index += 2
        elif character == quote:
            end = index + 1
            while end < len(text) and text[end] == quote:
                end += 1
            if not multiline:
                return index + 1
            if end - index >= 3:
                return end
            index = end
        else:
            index += 1
    return index  # The parser reports an unterminated string.
