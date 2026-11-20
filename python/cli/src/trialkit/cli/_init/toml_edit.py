"""Adds requirements to the dependency group `dev` of a `pyproject.toml`, and keeps the rest of the
file as it is.

`tomllib` reads TOML and keeps no positions, and the standard library does not write TOML. This
module scans the text for the spans that it must change, and inserts new text there: comments,
indentation, line endings and the final newline stay. It then reads the result back with `tomllib`.
A text that does not read back to what was meant is a conflict, and never a result.
"""

from __future__ import annotations

import copy
import json
import re
import tomllib
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

_GROUPS = ("dependency-groups",)
_BARE = re.compile(r"[A-Za-z0-9_-]+")
_NAME = re.compile(r"\s*([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)")
_WHITE = re.compile(r"[ \t]*")
_UNEDITABLE = "dependency-groups is written in a form that init cannot edit"
_INDENT = "    "


class _Unreadable(ValueError):
    """The text has a form that the scanner does not know."""


@dataclass(frozen=True, slots=True)
class ManifestEdit:
    """The new text of `pyproject.toml`, or why init cannot change it. A conflict means that the
    text is the old one, and that the user must edit the file."""

    text: str
    conflicts: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class _Statement:
    """A table header or a `key = value` line, and where it is. Offsets index the text. `end` is
    the end of the last line that the statement uses, before its line ending."""

    kind: Literal["header", "array", "value"]
    table: tuple[str, ...]
    key: tuple[str, ...]
    start: int
    value: tuple[int, int]
    end: int


def add_requirements(
    text: str | None, manifest: Mapping[str, Any], wanted: Sequence[str]
) -> ManifestEdit:
    """Adds each requirement of `wanted` whose name `[dependency-groups]` `dev` and
    `project.dependencies` do not have. `manifest` is the parsed text; `None` is no file."""
    source = text or ""
    declared = _declared(manifest)
    missing = [requirement for requirement in wanted if _name(requirement) not in declared]
    groups = manifest.get("dependency-groups")
    dev = groups.get("dev") if isinstance(groups, dict) else None
    if not missing:
        return ManifestEdit(source, ())
    if groups is not None and not isinstance(groups, dict):
        return ManifestEdit(source, ("dependency-groups is not a table",))
    if dev is not None and not isinstance(dev, list):
        return ManifestEdit(source, ("dependency-groups.dev is not an array",))
    try:
        edited = _edit(
            source, has_group=groups is not None, has_dev=dev is not None, missing=missing
        )
    except (IndexError, _Unreadable):
        edited = None
    if edited is None or not _reads_back(edited, manifest, missing):
        return ManifestEdit(source, (_UNEDITABLE,))
    return ManifestEdit(edited, ())


def _name(requirement: str) -> str | None:
    """The normalized name of a PEP 508 requirement, or `None` when it has none."""
    match = _NAME.match(requirement)
    return re.sub(r"[-_.]+", "-", match.group(1)).lower() if match else None


def _declared(manifest: Mapping[str, Any]) -> set[str]:
    """The names that `project.dependencies` and the group `dev` already have."""
    project = manifest.get("project")
    groups = manifest.get("dependency-groups")
    lists = (
        project.get("dependencies") if isinstance(project, dict) else None,
        groups.get("dev") if isinstance(groups, dict) else None,
    )
    items = [item for entries in lists if isinstance(entries, list) for item in entries]
    return {name for item in items if isinstance(item, str) and (name := _name(item))}


def _reads_back(text: str, manifest: Mapping[str, Any], missing: Sequence[str]) -> bool:
    """True when the text parses to the old manifest plus the new requirements, and nothing else."""
    try:
        after = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return False
    expected = copy.deepcopy(dict(manifest))
    groups = expected.setdefault("dependency-groups", {})
    groups["dev"] = [*groups.get("dev", []), *missing]
    return after == expected


def _edit(text: str, *, has_group: bool, has_dev: bool, missing: list[str]) -> str | None:
    if not has_group:
        return _append_group(text, missing)
    statements = _statements(text)
    if not has_dev:
        return _add_dev(text, statements, missing)
    span = _dev_span(statements)
    return None if span is None else _extend_array(text, span, missing)


def _eol(text: str) -> str:
    return "\r\n" if "\r\n" in text else "\n"


def _lines(items: Sequence[str], indent: str, eol: str) -> str:
    """One line for each item: a quoted string with a comma."""
    return "".join(f"{indent}{json.dumps(item)},{eol}" for item in items)


def _indent_of(text: str, position: int) -> str:
    """The white space at the start of the line that holds the position."""
    match = _WHITE.match(text, text.rfind("\n", 0, position) + 1)
    return match.group() if match else ""


def _element_indent(text: str, array_start: int, element_start: int) -> str:
    """The indentation of an element: its own, or one level in from the line of the `[`."""
    line_start = text.rfind("\n", 0, element_start) + 1
    if text[line_start:element_start].strip():
        return _indent_of(text, array_start) + _INDENT
    return text[line_start:element_start]


def _append_group(text: str, missing: list[str]) -> str:
    """A new table at the end of the file. A file that ends without a newline stays so."""
    eol = _eol(text)
    block = f"[dependency-groups]{eol}dev = [{eol}{_lines(missing, _INDENT, eol)}]"
    if not text:
        return f"{block}\n"
    final_newline = text.endswith("\n")
    body = text if final_newline else f"{text}{eol}"
    if not body.endswith(eol + eol):
        body += eol
    return f"{body}{block}{eol if final_newline else ''}"


def _add_dev(text: str, statements: list[_Statement], missing: list[str]) -> str | None:
    """A new key `dev` after the last line of the table `[dependency-groups]`."""
    header = next((s for s in statements if s.kind == "header" and s.table == _GROUPS), None)
    if header is None:
        return None
    members = [s for s in statements if s.kind == "value" and s.table == _GROUPS]
    last = members[-1] if members else header
    indent = _indent_of(text, last.start) if members else ""
    eol = _eol(text)
    lines = _lines(missing, indent + _INDENT, eol)
    return f"{text[: last.end]}{eol}{indent}dev = [{eol}{lines}{indent}]{text[last.end :]}"


def _dev_span(statements: list[_Statement]) -> tuple[int, int] | None:
    """The span of the value of `dev`, in a table or as a dotted key at the top."""
    for statement in statements:
        place = (statement.table, statement.key)
        if statement.kind == "value" and place in ((_GROUPS, ("dev",)), ((), (*_GROUPS, "dev"))):
            return statement.value
    return None


def _extend_array(text: str, span: tuple[int, int], missing: list[str]) -> str | None:
    start, end = span
    if text[start] != "[":
        return None
    elements = _elements(text, start, end)
    quoted = [json.dumps(item) for item in missing]
    if "\n" not in text[start:end]:
        if not elements:
            return f"{text[:start]}[{', '.join(quoted)}]{text[end:]}"
        last_end = elements[-1][1]
        return f"{text[:last_end]}{''.join(f', {item}' for item in quoted)}{text[last_end:]}"
    return _extend_lines(text, span, elements, missing)


def _extend_lines(
    text: str, span: tuple[int, int], elements: list[tuple[int, int]], missing: list[str]
) -> str | None:
    """Adds the requirements to an array that spans lines, one line for each."""
    start, end = span
    close = end - 1
    eol = _eol(text)
    if not elements:
        line_start = text.rfind("\n", 0, close) + 1
        lead = text[line_start:close]
        if lead.strip():
            return None
        return f"{text[:line_start]}{_lines(missing, lead + _INDENT, eol)}{text[line_start:]}"
    last_start, last_end = elements[-1]
    indent = _element_indent(text, start, last_start)
    if "\n" not in text[last_end:close]:
        tail = "".join(f",{eol}{indent}{json.dumps(item)}" for item in missing)
        return f"{text[:last_end]}{tail}{text[last_end:]}"
    after = _skip_blank(text, last_end)
    trailing = text[after] == ","
    line_end = _line_end(text, after if trailing else last_end)
    rows = [f"{eol}{indent}{json.dumps(item)}," for item in missing]
    if not trailing:
        rows[-1] = rows[-1].removesuffix(",")
    edited = f"{text[:line_end]}{''.join(rows)}{text[line_end:]}"
    if trailing:
        return edited
    return f"{edited[:last_end]},{edited[last_end:]}"


def _elements(text: str, start: int, end: int) -> list[tuple[int, int]]:
    """The spans of the elements of the array that `text[start:end]` holds."""
    elements: list[tuple[int, int]] = []
    position = start + 1
    while True:
        position = _skip_blank(text, position)
        if position >= end - 1:
            return elements
        element_end = _value_end(text, position)
        elements.append((position, element_end))
        position = _skip_blank(text, element_end)
        if text[position] == ",":
            position += 1


def _statements(text: str) -> list[_Statement]:
    """Each table header and each `key = value` line of the text, with the table that holds it."""
    statements: list[_Statement] = []
    table: tuple[str, ...] = ()
    position = 0
    while True:
        position = _skip_blank(text, position)
        if position >= len(text):
            return statements
        start = position
        if text[position] == "[":
            width = 2 if text.startswith("[[", position) else 1
            table, position = _key_path(text, position + width)
            position += width
            kind: Literal["header", "array"] = "array" if width == 2 else "header"
            statements.append(
                _Statement(kind, table, (), start, (position, position), _line_end(text, position))
            )
        else:
            key, position = _key_path(text, position)
            if text[position] != "=":
                raise _Unreadable
            position = _skip_spaces(text, position + 1)
            end = _value_end(text, position)
            statements.append(
                _Statement("value", table, key, start, (position, end), _line_end(text, end))
            )
            position = end
        position = _line_end(text, position)


def _key_path(text: str, position: int) -> tuple[tuple[str, ...], int]:
    """A dotted key, and the position after it. A quoted part is read as it is written."""
    parts: list[str] = []
    while True:
        position = _skip_spaces(text, position)
        if text[position] in "\"'":
            end = _string_end(text, position)
            parts.append(text[position + 1 : end - 1])
            position = end
        else:
            match = _BARE.match(text, position)
            if match is None:
                raise _Unreadable
            parts.append(match.group())
            position = match.end()
        position = _skip_spaces(text, position)
        if text[position] != ".":
            return tuple(parts), position
        position += 1


def _value_end(text: str, start: int) -> int:
    """The end of the value that starts at `start`."""
    first = text[start]
    if first in "\"'":
        return _string_end(text, start)
    if first in "[{":
        return _compound_end(text, start)
    position = start
    while position < len(text) and text[position] not in " \t\r\n,]}#":
        position += 1
    return position


def _compound_end(text: str, start: int) -> int:
    """The end of an array or an inline table, which can hold strings and comments."""
    closers = ["}" if text[start] == "{" else "]"]
    position = start + 1
    while closers:
        character = text[position]
        if character in "\"'":
            position = _string_end(text, position)
            continue
        if character == "#":
            position = _line_end(text, position)
            continue
        if character == "[":
            closers.append("]")
        elif character == "{":
            closers.append("}")
        elif character == closers[-1]:
            closers.pop()
        position += 1
    return position


def _string_end(text: str, start: int) -> int:
    """The end of a string of one of the four kinds of TOML."""
    quote = text[start]
    escapes = quote == '"'
    multiline = text.startswith(quote * 3, start)
    position = start + (3 if multiline else 1)
    while True:
        character = text[position]
        if escapes and character == "\\":
            position += 2
        elif multiline and text.startswith(quote * 3, position):
            run = 3
            while text.startswith(quote, position + run):
                run += 1
            return position + run
        elif not multiline and character == quote:
            return position + 1
        else:
            position += 1


def _skip_spaces(text: str, position: int) -> int:
    while position < len(text) and text[position] in " \t":
        position += 1
    return position


def _skip_blank(text: str, position: int) -> int:
    """Skips white space, line endings and comments."""
    while position < len(text):
        if text[position] in " \t\r\n":
            position += 1
        elif text[position] == "#":
            position = _line_end(text, position)
        else:
            break
    return position


def _line_end(text: str, position: int) -> int:
    """The position of the line ending that follows `position`, or the end of the text."""
    newline = text.find("\n", position)
    if newline < 0:
        return len(text)
    return newline - 1 if newline > position and text[newline - 1] == "\r" else newline
