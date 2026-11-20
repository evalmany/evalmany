"""Check JSON syntax iteratively, without constructing the value."""

from __future__ import annotations

from typing import Literal

Expected = Literal[
    "value", "key", "colon", "array_first", "array_rest", "object_first", "object_rest", "end"
]
_DIGITS = "0123456789"
_HEX = "0123456789abcdefABCDEF"
_LITERALS = {"t": "true", "f": "false", "n": "null"}


def valid_json_syntax(text: str) -> bool:
    """Check the entire JSON text without recursion."""
    pending: list[Expected] = ["end", "value"]
    index = 0
    while pending:
        index = _skip_space(text, index)
        expected = pending.pop()
        if expected == "end":
            return index == len(text)
        index = _consume(text, index, expected, pending)
        if index < 0:
            return False
    return False


def _skip_space(text: str, index: int) -> int:
    while index < len(text) and text[index] in " \t\n\r":
        index += 1
    return index


def _consume(text: str, index: int, expected: Expected, pending: list[Expected]) -> int:
    character = text[index : index + 1]
    if expected == "value":
        return _value_end(text, index, pending)
    if expected == "key":
        return _string_end(text, index) if character == '"' else -1
    if expected == "colon":
        return index + 1 if character == ":" else -1
    if expected in ("array_first", "array_rest"):
        return _array(text, index, expected, pending)
    if expected in ("object_first", "object_rest"):
        return _object(text, index, expected, pending)
    return -1


def _array(text: str, index: int, expected: Expected, pending: list[Expected]) -> int:
    character = text[index : index + 1]
    if character == "]":
        return index + 1
    if expected == "array_rest":
        if character != ",":
            return -1
        index += 1
    pending.extend(("array_rest", "value"))
    return index


def _object(text: str, index: int, expected: Expected, pending: list[Expected]) -> int:
    character = text[index : index + 1]
    if character == "}":
        return index + 1
    if expected == "object_rest":
        if character != ",":
            return -1
        index += 1
    pending.extend(("object_rest", "value", "colon", "key"))
    return index


def _value_end(text: str, index: int, pending: list[Expected]) -> int:
    character = text[index : index + 1]
    if character in ("[", "{"):
        pending.append("array_first" if character == "[" else "object_first")
        return index + 1
    if character == '"':
        return _string_end(text, index)
    literal = _LITERALS.get(character)
    if literal is not None:
        return index + len(literal) if text.startswith(literal, index) else -1
    return _number_end(text, index)


def _string_end(text: str, start: int) -> int:
    index = start + 1
    while index < len(text):
        character = text[index]
        index += 1
        if character == '"':
            return index
        if ord(character) < 32:
            return -1
        if character != "\\":
            continue
        if index >= len(text):
            return -1
        escape = text[index]
        index += 1
        if escape in '"\\/bfnrt':
            continue
        digits = text[index : index + 4]
        if escape != "u" or len(digits) != 4 or any(char not in _HEX for char in digits):
            return -1
        index += 4
    return -1


def _digits_end(text: str, index: int) -> int:
    while index < len(text) and text[index] in _DIGITS:
        index += 1
    return index


def _number_end(text: str, start: int) -> int:
    index = start
    if text[index : index + 1] == "-":
        index += 1
    first = text[index : index + 1]
    if first == "0":
        index += 1
    elif first and first in _DIGITS:
        index = _digits_end(text, index)
    else:
        return -1
    if text[index : index + 1] == ".":
        index += 1
        before = index
        index = _digits_end(text, index)
        if index == before:
            return -1
    exponent = text[index : index + 1]
    if exponent in ("e", "E"):
        index += 1
        if text[index : index + 1] in ("+", "-"):
            index += 1
        before = index
        index = _digits_end(text, index)
        if index == before:
            return -1
    return index
