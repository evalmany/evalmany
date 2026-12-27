"""Shared document and JSON-value checks for the case file readers."""

from __future__ import annotations

import math
import os
from collections.abc import Sequence
from datetime import date, time
from typing import Any

from evalmany.core import EvalCase, cases_from_rows
from evalmany.core.internal import MAX_CASE_FILE_DEPTH
from evalmany.core.util import describe_value

NESTING_ERROR = f"nested deeper than {MAX_CASE_FILE_DEPTH} levels"


def read_text(path: str | os.PathLike[str], reader: str) -> tuple[str, str]:
    file = os.fspath(path)
    if not isinstance(file, str) or not file:
        raise TypeError(f"{reader}: path must be a non-empty string, got {describe_value(file)}")
    try:
        with open(file, encoding="utf-8-sig", errors="replace", newline="") as source:
            return file, source.read()
    except OSError as error:
        raise OSError(f"{file}: cannot read the file") from error


def document_cases(
    document: object,
    file: str,
    kind: str,
    *,
    lines: Sequence[int] | None = None,
    depth_line: int = 1,
) -> list[EvalCase[Any, Any]]:
    check_json_values(document, file, kind, depth_line=depth_line)
    if not isinstance(document, dict) or "cases" not in document:
        raise TypeError(f"{file}:1: the document must be a mapping with a cases array")
    unknown = next((key for key in document if key != "cases"), None)
    if unknown is not None:
        raise TypeError(f"{file}:1: the document has unknown key {describe_value(unknown)}")
    return cases_from_rows(document["cases"], source=file, lines=lines)


def exact_integer(value: int) -> bool:
    try:
        number = float(value)
    except OverflowError:
        return False
    return math.isfinite(number) and number == value


def check_json_values(value: object, file: str, kind: str, *, depth_line: int) -> None:
    """Reject parser values that JSON and ECMAScript cannot represent exactly."""
    pending = [(value, 0)]
    while pending:
        item, depth = pending.pop()
        if isinstance(item, list | dict):
            depth += 1
            if depth > MAX_CASE_FILE_DEPTH:
                raise TypeError(f"{file}:{depth_line}: {NESTING_ERROR}")
        if item is None or isinstance(item, str | bool):
            continue
        if isinstance(item, int | float):
            _check_number(item, file, kind)
        elif isinstance(item, list):
            pending.extend((child, depth) for child in reversed(item))
        elif isinstance(item, dict):
            if any(not isinstance(key, str) for key in item):
                raise TypeError(f"{file}:1: object keys must be strings")
            pending.extend((child, depth) for child in reversed(item.values()))
        elif isinstance(item, date | time):
            raise TypeError(f"{file}:1: {kind} date and time values are not supported")
        else:
            raise TypeError(f"{file}:1: {type(item).__name__} is not a JSON value")


def _check_number(value: int | float, file: str, kind: str) -> None:
    if isinstance(value, int):
        if not exact_integer(value):
            raise TypeError(f"{file}:1: integer is not exactly a double")
    elif not math.isfinite(value):
        raise TypeError(f"{file}:1: {kind} non-finite numbers are not supported")
