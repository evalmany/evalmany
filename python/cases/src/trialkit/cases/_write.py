"""Write draft cases to a new YAML or JSON Lines file, for a person to review."""

from __future__ import annotations

import os
from collections.abc import Sequence
from dataclasses import fields
from pathlib import Path
from typing import Any

from trialkit.cases._common import NESTING_ERROR
from trialkit.core import EvalCase, cases_from_rows
from trialkit.core.internal import case_row, case_row_too_deep
from trialkit.core.util import canonical_json, describe_value, error_message

__all__ = ["write_cases"]

_WHO = "write_cases"
_FORMATS = {".jsonl": "jsonl", ".yaml": "yaml", ".yml": "yaml"}


def write_cases(path: str | os.PathLike[str], rows: Sequence[Any]) -> None:
    """Write cases to a new file, for a person to review.

    The extension chooses the format: `.yaml` and `.yml` write a YAML 1.2 document with one `cases`
    array (it needs the `yaml` extra, `ruamel.yaml`), and `.jsonl` writes one canonical JSON row on
    each line, ended by `\\n`. `rows` are `EvalCase` values or case rows as dicts.

    The rows go through `cases_from_rows`, the rule of the case readers, and a YAML draft must also
    fit in a case file (at most 64 levels). The whole text is made before the file is: a row that
    is not valid, or a parser that is missing, leaves no file. The file is created exclusively, so
    an existing file is never overwritten or extended: the call raises `FileExistsError`. When the
    write fails, the file that this call created is deleted, and no other. A draft that is gone
    already is no failure. When the delete fails for another reason, the call raises an `OSError`
    that names the draft that stays, with the write error as its cause (an interrupt or an exit
    goes on as it is, with that report as a note). The directory must exist. The writer keeps null
    input and leaves out `None` optional fields, empty `tags` and empty `metadata`.
    """
    file = _checked_path(path)
    fmt = _format_of(file)
    cases = _checked_rows(rows, fmt)
    text = _json_lines(cases) if fmt == "jsonl" else _yaml_document(cases)
    _create_with(file, text)


def _checked_path(path: object) -> str:
    file = os.fspath(path) if isinstance(path, os.PathLike) else path
    if not isinstance(file, str) or file == "":
        raise TypeError(f"{_WHO}: path must be a non-empty string, got {describe_value(file)}")
    return file


def _format_of(file: str) -> str:
    fmt = _FORMATS.get(Path(file).suffix)
    if fmt is None:
        raise TypeError(
            f"{_WHO}: expected a .yaml, .yml or .jsonl file, got {describe_value(file)}"
        )
    return fmt


def _checked_rows(rows: object, fmt: str) -> list[dict[str, Any]]:
    """The rows as the readers read them, with only the fields that have a value."""
    if isinstance(rows, list | tuple):
        # Leave marks untouched for the reader to validate and capture.
        case_fields = fields(EvalCase)
        rows = [
            {field.name: getattr(row, field.name) for field in case_fields}
            if isinstance(row, EvalCase)
            else row
            for row in rows
        ]
    source = f"{_WHO} rows"
    cases = [case_row(case) for case in cases_from_rows(rows, source=source)]
    for index, row in enumerate(cases, 1):
        for field, value in row.items():
            if not _builtin_json(value):
                raise TypeError(
                    f"{source}: row {index}: {field} must be plain JSON; use built-in types"
                )
    cases_from_rows(cases, source=source)
    if fmt == "yaml":
        for index, row in enumerate(cases, 1):
            if case_row_too_deep(row):
                raise TypeError(f"{source}: row {index}: {NESTING_ERROR}")
    return cases


def _builtin_json(value: Any) -> bool:
    """The case reader already checked JSON validity; disallow draft-specific conversions."""
    pending = [value]
    seen: set[int] = set()
    while pending:
        item = pending.pop()
        kind = type(item)
        if kind is dict or kind is list or kind is tuple:
            identity = id(item)
            if identity in seen:
                continue
            seen.add(identity)
        if kind is dict:
            if any(type(key) is not str for key in item):
                return False
            pending.extend(item.values())
        elif kind is list or kind is tuple:
            pending.extend(item)
        elif item is not None and not any(kind is scalar for scalar in (str, bool, int, float)):
            return False
    return True


def _json_lines(cases: Sequence[dict[str, Any]]) -> str:
    return "".join(f"{canonical_json(row)}\n" for row in cases)


def _yaml_document(cases: Sequence[dict[str, Any]]) -> str:
    try:
        from ._yaml_write import yaml_document
    except ModuleNotFoundError as error:
        if error.name not in {"ruamel", "ruamel.yaml"}:
            raise
        raise ImportError(
            f"{_WHO} requires ruamel.yaml; pip install trialkit-cases[yaml]"
        ) from error
    return yaml_document(cases)


def _create_with(file: str, text: str, who: str = _WHO) -> None:
    """Creates the file and writes the text. A failed write deletes the file that this call made."""
    try:
        # `newline=""` writes `\n` as it is, also on Windows. The `with` below closes the file.
        handle = open(file, "x", encoding="utf-8", newline="")  # noqa: SIM115
    except FileExistsError as error:
        raise FileExistsError(
            f"{who}: {file} already exists; write to a new path, or delete the file first"
        ) from error
    try:
        with handle:
            handle.write(text)
    except BaseException as error:
        _delete_draft(file, error, who)
        raise


def _delete_draft(file: str, write_error: BaseException, who: str) -> None:
    """Deletes the draft that a failed write left, or reports the draft that stays.

    A draft that is gone already is no failure. A draft that stays blocks the next `write_cases`
    call, which refuses an existing file, so the report names its path. A write error that is an
    `Exception` is the cause of an `OSError` with the report. An interrupt or an exit goes on as
    it is, with the report as a note.
    """
    try:
        os.unlink(file)
    except FileNotFoundError:
        return
    except OSError as error:
        report = (
            f"{who}: the write failed ({error_message(write_error)}), and the partial draft "
            f"{file} could not be deleted ({error_message(error)}); delete it by hand"
        )
        if not isinstance(write_error, Exception):
            write_error.add_note(report)
            return
        raise OSError(report) from write_error
