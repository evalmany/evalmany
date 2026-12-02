"""Read one file of cases, or validate rows from any source, with the same case rules."""

from __future__ import annotations

import os
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, TextIO

from trialkit.core._definitions import EvalCase
from trialkit.core._hashing import case_json_problem
from trialkit.core._jsonl import Unreadable, content_lines, parse_json_line
from trialkit.core._jsontext import describe_value, json_kind, whole_number
from trialkit.core._validate import _read_case_marks, require_text

_CASE_FIELDS = frozenset({"id", "input", "expected", "tags", "metadata", "skip", "xfail"})
_CSV_FIELDS = frozenset({"id", "input", "expected", "tags"})


def read_cases(path: str | os.PathLike[str]) -> list[EvalCase[Any, Any]]:
    """Return ordered cases from a UTF-8 JSON Lines or CSV file.

    The file extension chooses the format. A bad line or row raises `TypeError` with its path,
    first physical line and reason. Empty files fail: a dataset that ran nothing must not pass.
    """
    file = os.fspath(path)
    if not isinstance(file, str) or file == "":
        raise TypeError(f"read_cases: path must be a non-empty string, got {describe_value(file)}")
    suffix = Path(file).suffix
    if suffix not in {".jsonl", ".csv"}:
        raise TypeError(f"read_cases: expected a .jsonl or .csv file, got {describe_value(file)}")
    cases: list[EvalCase[Any, Any]] = []
    ids: set[str] = set()
    last = 0
    if suffix == ".jsonl":
        try:
            for number, text in content_lines(file):
                last = number
                value, reason = parse_json_line(text)
                if reason is not None:
                    raise _problem(file, number, reason)
                _add_case(file, number, value, cases, ids)
        except Unreadable as error:
            raise OSError(f"{file}: cannot read the file") from error
    else:
        last = _read_csv_cases(file, cases, ids)
    if not cases:
        raise _problem(file, last or 1, "the file has no cases")
    return cases


def cases_from_rows(
    rows: object, *, source: str, lines: Sequence[int | float] | None = None
) -> list[EvalCase[Any, Any]]:
    """Validate case rows from any source (a database, an API, a parser) like `read_cases`.

    `source` names where the rows came from: a file path, `tickets-api`, a table name. `lines`,
    when given, has the positive line of each row in that source. A problem raises `TypeError` as
    `<source>:<line>: <reason>` with `lines`, and `<source>: row <n>: <reason>` without them.
    """
    if not isinstance(source, str) or source == "":
        raise TypeError(
            f"cases_from_rows: source must be a non-empty string, got {describe_value(source)}"
        )
    if not isinstance(rows, list):
        raise TypeError(f"{source}: cases must be an array")
    if not rows:
        raise TypeError(f"{source}: no cases")
    if lines is not None and (
        not isinstance(lines, Sequence)
        or isinstance(lines, str | bytes | bytearray)
        or len(lines) != len(rows)
        or any(
            (number := whole_number(line)) is None or not 1 <= number <= 2**53 - 1 for line in lines
        )
    ):
        raise TypeError(
            "cases_from_rows: lines must be one positive integer per row, "
            f"got {describe_value(lines)}"
        )
    cases: list[EvalCase[Any, Any]] = []
    ids: set[str] = set()
    for index, row in enumerate(rows):
        _add_case(source, int(lines[index]) if lines is not None else None, row, cases, ids)
    return cases


def _problem(file: str, line: int, reason: str) -> TypeError:
    return TypeError(f"{file}:{line}: {reason}")


def _read_csv_cases(file: str, cases: list[EvalCase[Any, Any]], ids: set[str]) -> int:
    header: list[str] | None = None
    last = 0
    try:
        with open(file, encoding="utf-8-sig", errors="replace", newline="") as input_file:
            for number, fields in _csv_rows(file, input_file):
                last = number
                if header is None:
                    header = fields
                    if len(header) != len(set(header)):
                        raise _problem(file, number, "CSV header has duplicate columns")
                    if "id" not in header or "input" not in header:
                        raise _problem(file, number, "CSV header must include id and input")
                else:
                    if len(fields) != len(header):
                        raise _problem(
                            file,
                            number,
                            f"CSV row has {len(fields)} fields, expected {len(header)}",
                        )
                    values = dict(zip(header, fields, strict=True))
                    metadata = {
                        name: value for name, value in values.items() if name not in _CSV_FIELDS
                    }
                    row: dict[str, Any] = {"id": values["id"], "input": values["input"]}
                    if values.get("expected"):
                        row["expected"] = values["expected"]
                    if values.get("tags"):
                        row["tags"] = values["tags"].split(";")
                    if metadata:
                        row["metadata"] = metadata
                    _add_case(file, number, row, cases, ids)
    except OSError as error:
        raise OSError(f"{file}: cannot read the file") from error
    if header is None:
        raise _problem(file, 1, "the file has no header")
    return last


@dataclass(slots=True)
class _CsvState:
    line: int = 1
    row_line: int = 1
    previous_cr: bool = False
    quoted: bool = False
    after_quote: bool = False
    fields: list[str] = field(default_factory=list)
    cell: list[str] = field(default_factory=list)


def _csv_rows(file: str, input_file: TextIO) -> Iterator[tuple[int, list[str]]]:
    """Stream RFC 4180 rows without the csv module's process-wide field-size limit."""
    state = _CsvState()
    while text := input_file.read(64 * 1024):
        for char in text:
            row = _csv_step(state, char, file)
            if row is not None:
                yield row
    if state.quoted:
        raise _problem(file, state.row_line, "unterminated quoted field")
    if state.fields or state.cell or state.after_quote:
        state.fields.append("".join(state.cell))
        yield state.row_line, state.fields


def _csv_step(state: _CsvState, char: str, file: str) -> tuple[int, list[str]] | None:
    was_cr = state.previous_cr
    state.previous_cr = char == "\r"
    if char == "\r" or (char == "\n" and not was_cr):
        state.line += 1
    if char == "\n" and was_cr and not state.quoted:
        return None
    if not state.quoted and char in ",\r\n":
        return _csv_separator(state, char)
    _append_csv_char(state, char, file)
    return None


def _csv_separator(state: _CsvState, char: str) -> tuple[int, list[str]] | None:
    blank = not state.fields and not state.cell and not state.after_quote
    if not blank or char == ",":
        state.fields.append("".join(state.cell))
    state.cell = []
    state.after_quote = False
    if char == ",":
        return None
    row = state.row_line, state.fields
    state.fields = []
    state.row_line = state.line
    return row


def _append_csv_char(state: _CsvState, char: str, file: str) -> None:
    if state.quoted:
        if char == '"':
            state.quoted = False
            state.after_quote = True
        else:
            state.cell.append(char)
        return
    if state.after_quote:
        if char != '"':
            raise _problem(file, state.row_line, "unexpected character after closing quote")
        state.cell.append('"')
        state.quoted = True
        state.after_quote = False
        return
    if char == '"':
        if state.cell:
            raise _problem(file, state.row_line, "unexpected quote in unquoted field")
        state.quoted = True
        return
    state.cell.append(char)


def _add_case(
    file: str,
    line: int | None,
    value: object,
    cases: list[EvalCase[Any, Any]],
    ids: set[str],
) -> None:
    index = len(cases)
    try:
        path = f"dataset.cases[{index}]"
        if not isinstance(value, Mapping):
            raise TypeError(f"{path} must be an EvalCase, got {describe_value(value)}")
        row = value
        keys: list[str] = []
        for key in row:
            if not isinstance(key, str):
                raise TypeError(f"{path} key must be a string, not {json_kind(key)}")
            keys.append(key)
        unknown = next((key for key in keys if key not in _CASE_FIELDS), None)
        if "id" not in keys:
            raise TypeError(f"{path}.id must be a non-empty string, got undefined")
        case_id = row["id"]
        require_text(f"{path}.id", case_id)
        marks = _read_case_marks(lambda key: row[key] if key in keys else None, path)
        # Keep unknown fields after the marks in error precedence without looking up their values.
        if unknown is not None:
            raise TypeError(f'{path} has unknown field "{unknown}"')
        if "input" not in keys:
            raise TypeError(f"{path}.input is required")
        if case_id in ids:
            raise TypeError(f'dataset "{file}" has two cases with id "{case_id}"')
        _require_case_json(case_id, f"{path}.id")
        case_input = row["input"]
        _require_case_json(case_input, f"{path}.input")
        expected = row["expected"] if "expected" in keys else None
        if expected is not None:
            _require_case_json(expected, f"{path}.expected")
        # The mark validator already checked metadata's JSON validity.
        for key in ("tags", "skip", "xfail"):
            if marks[key] is not None:
                _require_case_json(marks[key], f"{path}.{key}")
        case = EvalCase(id=case_id, input=case_input, expected=expected, **marks)
        ids.add(case.id)
        cases.append(case)
    except TypeError as error:
        if line is None:
            raise TypeError(f"{file}: row {index + 1}: {error}") from error
        raise _problem(file, line, str(error)) from error


def _require_case_json(value: object, path: str) -> None:
    if problem := case_json_problem(value):
        raise TypeError(f"{path} must be a JSON value: {problem}")
