"""Write draft cases to a new YAML or JSON Lines file, for a person to review."""

from __future__ import annotations

import io
import os
import re
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from trialkit.cases._common import MAX_DEPTH, NESTING_ERROR, exact_integer
from trialkit.core import EvalCase, cases_from_rows
from trialkit.core.util import canonical_json, case_row, describe_value, error_message, json_levels

__all__ = ["write_cases"]

_WHO = "write_cases"
_FORMATS = {".jsonl": "jsonl", ".yaml": "yaml", ".yml": "yaml"}
# A case file is a mapping (level 1) that holds the `cases` array (level 2) of the case objects.
_LEVELS_ABOVE_ROW = 2
# A plain scalar that a reader could take for another type, which the YAML library may not quote:
# a number, a date or a timestamp (which our readers refuse), and the words that YAML 1.1 reads as
# booleans. ASCII only, as in the TypeScript twin.
_AMBIGUOUS = re.compile(
    r"(?:[-+]?[.0-9][^\n]*|y|n|yes|no|on|off|true|false|null|~|<<|=)", re.IGNORECASE | re.ASCII
)
# Text that a plain or a block scalar cannot hold safely: control characters, the line breaks of
# YAML 1.1 (NEL, LS, PS) and the byte order mark. A double-quoted scalar escapes them.
_UNSAFE = re.compile("[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\ufeff\ufffe\uffff]")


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
    goes on as it is, with that report as a note). The directory must exist. A row has only the
    fields that have a value: `None` fields, empty `tags` and empty `metadata` are left out.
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
        rows = [case_row(row) if isinstance(row, EvalCase) else row for row in rows]
    cases = [case_row(case) for case in cases_from_rows(rows, source=f"{_WHO} rows")]
    if fmt == "yaml":
        for index, row in enumerate(cases):
            if _LEVELS_ABOVE_ROW + json_levels(row) > MAX_DEPTH:
                raise TypeError(f"{_WHO} rows: row {index + 1}: {NESTING_ERROR}")
    return cases


def _json_lines(cases: Sequence[dict[str, Any]]) -> str:
    return "".join(f"{canonical_json(row)}\n" for row in cases)


def _yaml_document(cases: Sequence[dict[str, Any]]) -> str:
    """A YAML 1.2 document with one `cases` array.

    An object that appears twice is written twice, never as an alias, and a line is never folded.
    The scalars that the library would leave plain, and that a reader could take for another type
    or cannot hold, are double-quoted. Text with several lines is a literal block, unless it starts
    with a space or a line break: such a block needs an indentation indicator, which ruamel.yaml
    0.17.11 writes in a form that it cannot read, so that text is double-quoted too. A whole number
    that no double holds is written as the float that it rounds to: the readers refuse an integer
    that is not exactly a double.
    """
    try:
        from ruamel.yaml import YAML
        from ruamel.yaml.nodes import MappingNode
        from ruamel.yaml.representer import SafeRepresenter
    except ModuleNotFoundError as error:
        if error.name not in {"ruamel", "ruamel.yaml"}:
            raise
        raise ImportError(
            f"{_WHO} requires ruamel.yaml; pip install trialkit-cases[yaml]"
        ) from error

    class Quoted(str):
        """Text that is written in double quotes."""

    class Block(str):
        """Text with several lines that is written as a literal block."""

    class Row(dict[str, Any]):
        """A mapping that is written with its keys in the order of the row: id, input, expected."""

    class Representer(SafeRepresenter):
        def ignore_aliases(self, data: Any) -> bool:
            return True

    def quoted(dumper: Any, data: Quoted) -> Any:
        return dumper.represent_scalar("tag:yaml.org,2002:str", str(data), style='"')

    def block(dumper: Any, data: Block) -> Any:
        return dumper.represent_scalar("tag:yaml.org,2002:str", str(data), style="|")

    def ordered(dumper: Any, data: Row) -> Any:
        pairs = [
            (dumper.represent_data(key), dumper.represent_data(item)) for key, item in data.items()
        ]
        return MappingNode("tag:yaml.org,2002:map", pairs, flow_style=False)

    Representer.add_representer(Row, ordered)
    Representer.add_representer(Quoted, quoted)
    Representer.add_representer(Block, block)

    def needs_quotes(text: str) -> bool:
        return bool(_AMBIGUOUS.fullmatch(text) or _UNSAFE.search(text))

    def needs_indicator(text: str) -> bool:
        """True for text with several lines that starts with a space or a line break."""
        return "\n" in text and text.startswith((" ", "\n"))

    def styled(value: Any) -> Any:
        if isinstance(value, dict):
            return Row({styled_key(key): styled(item) for key, item in value.items()})
        if isinstance(value, list | tuple):
            return [styled(item) for item in value]
        if isinstance(value, str):
            if needs_quotes(value) or needs_indicator(value):
                return Quoted(value)
            return Block(value) if "\n" in value else value
        if isinstance(value, int) and not isinstance(value, bool) and not exact_integer(value):
            return float(value)
        return value

    def styled_key(text: str) -> str:
        return Quoted(text) if needs_quotes(text) or "\n" in text else text

    yaml = YAML(typ="safe", pure=True)
    yaml.Representer = Representer
    yaml.default_flow_style = False
    yaml.allow_unicode = True
    yaml.width = 2**31 - 1
    yaml.indent(mapping=2, sequence=4, offset=2)
    out = io.StringIO()
    yaml.dump({"cases": styled(list(cases))}, out)
    return out.getvalue()


def _create_with(file: str, text: str) -> None:
    """Creates the file and writes the text. A failed write deletes the file that this call made."""
    try:
        # `newline=""` writes `\n` as it is, also on Windows. The `with` below closes the file.
        handle = open(file, "x", encoding="utf-8", newline="")  # noqa: SIM115
    except FileExistsError as error:
        raise FileExistsError(
            f"{_WHO}: {file} already exists; write to a new path, or delete the file first"
        ) from error
    try:
        with handle:
            handle.write(text)
    except BaseException as error:
        _delete_draft(file, error)
        raise


def _delete_draft(file: str, write_error: BaseException) -> None:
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
            f"{_WHO}: the write failed ({error_message(write_error)}), and the partial draft "
            f"{file} could not be deleted ({error_message(error)}); delete it by hand"
        )
        if not isinstance(write_error, Exception):
            write_error.add_note(report)
            return
        raise OSError(report) from write_error
