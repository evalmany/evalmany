"""Behavior of `write_cases`, and the fixtures that the TypeScript `writeCases` also runs."""

from __future__ import annotations

import builtins
import json
import os
import re
import sys
import tempfile
from collections import UserDict
from collections.abc import Iterator
from enum import StrEnum
from pathlib import Path
from typing import Any

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from evalmany.cases import read_yaml_cases, write_cases
from evalmany.core import EvalCase, read_cases
from evalmany.core.internal import case_row
from evalmany.core.util import canonical_json

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/write-cases/expected.json").read_text(
        "utf-8"
    )
)


def _nested(levels: int) -> Any:
    value: Any = []
    for _ in range(levels - 1):
        value = [value]
    return value


def _revive(value: Any) -> Any:
    """Turns the tags of a fixture into values: `$number`, `$repeatString` and `$nested`."""
    if isinstance(value, list):
        return [_revive(item) for item in value]
    if not isinstance(value, dict):
        return value
    if len(value) == 1:
        tag, data = next(iter(value.items()))
        if tag == "$number":
            return float(data)
        if tag == "$repeatString":
            return data["text"] * data["count"]
        if tag == "$nested":
            assert data["of"] == "arrays"
            return _nested(data["levels"])
    return {key: _revive(item) for key, item in value.items()}


def _rows(value: Any) -> list[Any]:
    rows: list[Any] = _revive(value)
    return rows


@pytest.mark.parametrize("row", FIXTURE["files"], ids=lambda row: row["why"])
def test_writes_the_jsonl_of_the_shared_fixtures(tmp_path: Path, row: dict[str, Any]) -> None:
    path = tmp_path / "draft.jsonl"

    write_cases(path, _rows(row["rows"]))

    assert path.read_bytes() == row["jsonl"].encode("utf-8")
    # Numbers compare as doubles, so the comparison is of canonical JSON.
    assert [canonical_json(case_row(case)) for case in read_cases(path)] == [
        canonical_json(json.loads(line)) for line in row["jsonl"].split("\n")[:-1]
    ]


@pytest.mark.parametrize("row", FIXTURE["errors"], ids=lambda row: row["why"])
def test_refuses_the_shared_fixture_rows(tmp_path: Path, row: dict[str, Any]) -> None:
    target = "" if row["path"] == "" else str(tmp_path / row["path"])

    with pytest.raises(TypeError) as caught:
        write_cases(target, _rows(row["rows"]))

    expected = row["error"]["message"].replace("{fn}", "write_cases")
    expected = expected.replace("{shownPath}", json.dumps(target, ensure_ascii=False))
    assert str(caught.value) == expected
    # A refused call leaves no file.
    if target:
        assert not os.path.exists(target)


def test_writes_utf8_with_lf_and_a_final_lf(tmp_path: Path) -> None:
    path = tmp_path / "draft.jsonl"

    write_cases(
        path, [{"id": "a", "input": "caf\u00e9\r\nline"}, {"id": "b", "input": "\U0001f600"}]
    )

    data = path.read_bytes()
    assert data.startswith(b'{"id"')
    assert b"\r" not in data
    assert data.endswith(b"\n")
    assert "caf\u00e9\\r\\nline" in data.decode("utf-8")


def test_takes_eval_cases_and_rows(tmp_path: Path) -> None:
    cases = [EvalCase("a", {"q": 1}, expected="x", tags=("t",), metadata={"k": 1})]
    rows = [{"id": "a", "input": {"q": 1}, "expected": "x", "tags": ["t"], "metadata": {"k": 1}}]

    write_cases(tmp_path / "cases.jsonl", cases)
    write_cases(tmp_path / "rows.jsonl", rows)

    assert (tmp_path / "cases.jsonl").read_bytes() == (tmp_path / "rows.jsonl").read_bytes()


@pytest.mark.parametrize("suffix", ["jsonl", "yaml"])
def test_writes_the_metadata_values_the_reader_validated(tmp_path: Path, suffix: str) -> None:
    class ChangingMetadata(UserDict[str, object]):
        reads = 0

        def __getitem__(self, key: str) -> object:
            self.reads += 1
            return "checked" if self.reads == 1 else ["not flat"]

    metadata = ChangingMetadata(label="unused")
    path = tmp_path / f"draft.{suffix}"
    write_cases(path, [{"id": "a", "input": None, "metadata": metadata}])

    reader = read_cases if suffix == "jsonl" else read_yaml_cases
    (case,) = reader(path)
    assert case.metadata == {"label": "checked"}
    assert metadata.reads == 1


@pytest.mark.parametrize("suffix", ["jsonl", "yaml"])
def test_refuses_tag_list_subclasses_without_reading_them(tmp_path: Path, suffix: str) -> None:
    class ChangingTags(list[str]):
        def __iter__(self) -> Iterator[str]:
            raise AssertionError("write_cases must not read tags from a list subclass")

    tags = ChangingTags(["unused"])
    path = tmp_path / f"draft.{suffix}"
    with pytest.raises(
        TypeError, match=r"dataset\.cases\[0\]\.tags must be a built-in list or tuple"
    ):
        write_cases(path, [{"id": "a", "input": None, "tags": tags}])

    assert not path.exists()


@pytest.mark.parametrize("suffix", ["jsonl", "yaml"])
def test_writes_the_row_fields_the_reader_validated(tmp_path: Path, suffix: str) -> None:
    class ChangingRow(UserDict[str, object]):
        reads = 0

        def __getitem__(self, key: str) -> object:
            if key != "skip":
                return super().__getitem__(key)
            self.reads += 1
            return "checked" if self.reads == 1 else False

    row = ChangingRow(id="a", input=None, skip="unused")
    path = tmp_path / f"draft.{suffix}"
    write_cases(path, [row])

    reader = read_cases if suffix == "jsonl" else read_yaml_cases
    (case,) = reader(path)
    assert case.skip == "checked"
    assert row.reads == 1


@pytest.mark.parametrize("suffix", ["jsonl", "yaml"])
@pytest.mark.parametrize("as_case", [False, True], ids=["mapping", "eval_case"])
def test_writes_public_mapping_values_in_validation_order(
    tmp_path: Path, suffix: str, *, as_case: bool
) -> None:
    reads: list[str] = []

    class PublicView(dict[str, Any]):
        def __getitem__(self, key: str) -> Any:
            reads.append(key)
            value = super().__getitem__(key)
            if key == "input":
                return int(value)
            return "public" if key == "label" else value

    metadata = PublicView(label="private")
    raw = PublicView(
        expected="answer", input="42", metadata=metadata, xfail="x", skip="s", tags=["t"], id="a"
    )
    row = EvalCase("a", 42, metadata=metadata) if as_case else raw
    path = tmp_path / f"draft.{suffix}"
    write_cases(path, [row])

    reader = read_cases if suffix == "jsonl" else read_yaml_cases
    (case,) = reader(path)
    assert case.input == 42
    assert case.metadata == {"label": "public"}
    if as_case:
        assert reads == ["label"]
    else:
        assert reads == ["id", "tags", "skip", "xfail", "metadata", "label", "input", "expected"]


@pytest.mark.parametrize("suffix", ["jsonl", "yaml"])
def test_drafts_reject_non_builtin_case_data(tmp_path: Path, suffix: str) -> None:
    class Indexed(list[float]):
        def __getitem__(self, index: Any) -> Any:
            return "reviewed"

    class Label(StrEnum):
        REVIEWED = "reviewed"

    path = tmp_path / f"draft.{suffix}"
    for field, value in [("input", Indexed([float("nan")])), ("expected", Label.REVIEWED)]:
        row = {"id": "a", "input": None, field: value}
        with pytest.raises(TypeError, match=f"{field}.*plain JSON"):
            write_cases(path, [row])
        assert not path.exists()


@pytest.mark.parametrize("suffix", ["jsonl", "yaml"])
def test_drafts_read_back_the_same_builtin_case_data(tmp_path: Path, suffix: str) -> None:
    path = tmp_path / f"draft.{suffix}"
    write_cases(path, [{"id": "a", "input": ("reviewed", {"n": 2**60})}])
    reader = read_cases if suffix == "jsonl" else read_yaml_cases
    assert reader(path) == [EvalCase("a", ["reviewed", {"n": 2**60}])]


@pytest.mark.parametrize("suffix", ["jsonl", "yaml"])
def test_draft_revalidates_case_data_changed_by_a_later_row(tmp_path: Path, suffix: str) -> None:
    first = [0.0]

    class Later(UserDict[str, object]):
        def __getitem__(self, key: str) -> object:
            if key == "input":
                first[0] = float("nan")
            return super().__getitem__(key)

    path = tmp_path / f"draft.{suffix}"
    with pytest.raises(TypeError, match=r"row 1: .*input must be a JSON value"):
        write_cases(path, [{"id": "first", "input": first}, Later(id="second", input="ok")])
    assert not path.exists()


def test_does_not_change_the_rows_that_it_was_given(tmp_path: Path) -> None:
    rows: list[dict[str, Any]] = [
        {"id": "a", "input": {"b": 1, "a": [1]}, "expected": None, "tags": [], "metadata": {}}
    ]
    copy = json.loads(json.dumps(rows))

    write_cases(tmp_path / "draft.jsonl", rows)

    assert rows == copy


def test_jsonl_needs_no_yaml_parser(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _hide_ruamel(monkeypatch)
    path = tmp_path / "draft.jsonl"

    write_cases(path, [{"id": "a", "input": "x"}])

    assert path.read_text("utf-8") == '{"id":"a","input":"x"}\n'


def _hide_ruamel(monkeypatch: pytest.MonkeyPatch) -> None:
    original = builtins.__import__

    def missing(name: str, *args: Any, **kwargs: Any) -> Any:
        if name.startswith("ruamel"):
            raise ModuleNotFoundError("No module named 'ruamel'", name="ruamel")
        return original(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", missing)


@pytest.mark.parametrize("name", ["draft.jsonl", "draft.yaml", "draft.yml"])
def test_never_overwrites_or_extends_a_file(tmp_path: Path, name: str) -> None:
    path = tmp_path / name
    path.write_text("kept as it is\n", encoding="utf-8")

    with pytest.raises(FileExistsError) as caught:
        write_cases(path, [{"id": "a", "input": "x"}])

    assert str(caught.value) == (
        f"write_cases: {path} already exists; write to a new path, or delete the file first"
    )
    assert path.read_text("utf-8") == "kept as it is\n"


def test_refuses_an_empty_file_that_exists(tmp_path: Path) -> None:
    path = tmp_path / "draft.jsonl"
    path.write_text("", encoding="utf-8")

    with pytest.raises(FileExistsError):
        write_cases(path, [{"id": "a", "input": "x"}])

    assert path.read_text("utf-8") == ""


def test_does_not_make_a_folder(tmp_path: Path) -> None:
    path = tmp_path / "missing" / "draft.jsonl"

    with pytest.raises(FileNotFoundError):
        write_cases(path, [{"id": "a", "input": "x"}])

    assert not path.parent.exists()


class _FailingHandle:
    """A file whose write fails with the exception that the test gives."""

    def __init__(self, handle: Any, error: BaseException) -> None:
        self.handle = handle
        self.error = error

    def __enter__(self) -> _FailingHandle:
        return self

    def __exit__(self, *exception: object) -> None:
        self.handle.close()

    def write(self, text: str) -> int:
        raise self.error


def _fail_writes(monkeypatch: pytest.MonkeyPatch, path: Path, error: BaseException) -> None:
    """Makes the write to `path` fail with `error`."""
    real_open = builtins.open

    def failing_open(file: Any, *args: Any, **kwargs: Any) -> Any:
        handle = real_open(file, *args, **kwargs)
        return _FailingHandle(handle, error) if str(file) == str(path) else handle

    monkeypatch.setattr(builtins, "open", failing_open)


def _fail_deletes(monkeypatch: pytest.MonkeyPatch, error: OSError) -> None:
    """Makes a delete fail with `error`."""

    def failing_unlink(file: Any, *args: Any, **kwargs: Any) -> None:
        raise error

    monkeypatch.setattr(os, "unlink", failing_unlink)


def test_a_failed_write_deletes_the_file_that_it_made_and_no_other(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    other = tmp_path / "other.yaml"
    other.write_text("cases: []\n", encoding="utf-8")
    path = tmp_path / "draft.jsonl"
    _fail_writes(monkeypatch, path, OSError(28, "No space left on device"))

    with pytest.raises(OSError, match="No space left"):
        write_cases(path, [{"id": "a", "input": "x"}])

    monkeypatch.undo()
    assert not path.exists()
    assert other.read_text("utf-8") == "cases: []\n"


def test_names_the_draft_that_it_could_not_delete_with_the_write_error_as_the_cause(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "draft.jsonl"
    _fail_writes(monkeypatch, path, OSError(28, "No space left on device"))
    _fail_deletes(monkeypatch, PermissionError(13, "Access is denied"))

    with pytest.raises(OSError, match="could not be deleted") as caught:
        write_cases(path, [{"id": "a", "input": "x"}])

    monkeypatch.undo()
    assert str(caught.value) == (
        f"write_cases: the write failed ([Errno 28] No space left on device), and the partial "
        f"draft {path} could not be deleted ([Errno 13] Access is denied); delete it by hand"
    )
    assert isinstance(caught.value.__cause__, OSError)
    assert caught.value.__cause__.errno == 28
    assert path.exists()


def test_raises_the_write_error_as_it_is_when_the_draft_is_gone_already(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "draft.jsonl"
    write_error = OSError(28, "No space left on device")
    _fail_writes(monkeypatch, path, write_error)
    _fail_deletes(monkeypatch, FileNotFoundError(2, "No such file or directory"))

    with pytest.raises(OSError, match="No space left") as caught:
        write_cases(path, [{"id": "a", "input": "x"}])

    monkeypatch.undo()
    assert caught.value is write_error


@pytest.mark.parametrize("kind", [KeyboardInterrupt, SystemExit], ids=lambda kind: kind.__name__)
def test_keeps_an_interrupt_and_notes_the_draft_that_it_could_not_delete(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: type[BaseException]
) -> None:
    path = tmp_path / "draft.jsonl"
    error = kind()
    _fail_writes(monkeypatch, path, error)
    _fail_deletes(monkeypatch, PermissionError(13, "Access is denied"))

    with pytest.raises(kind) as caught:
        write_cases(path, [{"id": "a", "input": "x"}])

    monkeypatch.undo()
    assert caught.value is error
    assert any(str(path) in note and "could not be deleted" in note for note in error.__notes__)
    assert path.exists()


def _rows_of_yaml() -> list[EvalCase[Any, Any]]:
    return [
        EvalCase(
            "ticket-1",
            "The customer was charged twice.\nFind the duplicate invoice and refund it.",
            expected="billing",
            tags=["generated"],
            metadata={"generated": True, "generation.model": "openai:gpt-5", "generation.seed": 7},
        ),
        EvalCase("ticket-2", {"question": "Where is my order?", "ids": [1, 2.5, None]}, ["a"]),
        EvalCase("ticket-3", "No reference answer here"),
    ]


@pytest.mark.parametrize("name", ["draft.yaml", "draft.yml"])
def test_writes_yaml_that_read_yaml_cases_reads_back(tmp_path: Path, name: str) -> None:
    path = tmp_path / name

    write_cases(path, _rows_of_yaml())

    assert read_yaml_cases(path) == _rows_of_yaml()
    assert path.read_text("utf-8").startswith("cases:\n  - id: ticket-1\n")


@pytest.mark.parametrize("row", FIXTURE["files"], ids=lambda row: row["why"])
def test_writes_the_rows_of_the_shared_fixtures_as_yaml(
    tmp_path: Path, row: dict[str, Any]
) -> None:
    path = tmp_path / "draft.yaml"
    rows = _rows(row["rows"])
    if "yamlError" in row:
        with pytest.raises(TypeError) as caught:
            write_cases(path, rows)
        assert str(caught.value) == row["yamlError"].replace("{fn}", "write_cases")
        assert not path.exists()
    else:
        write_cases(path, rows)
        assert [canonical_json(case_row(case)) for case in read_yaml_cases(path)] == [
            canonical_json(json.loads(line)) for line in row["jsonl"].split("\n")[:-1]
        ]


def test_writes_text_with_several_lines_as_a_block_and_keeps_long_lines_whole(
    tmp_path: Path,
) -> None:
    path = tmp_path / "draft.yaml"
    long_line = "word " * 80 + "end"

    write_cases(path, [{"id": "a", "input": f"first\nsecond\n{long_line}"}])

    text = path.read_text("utf-8")
    assert "input: |" in text
    assert f"    {long_line}\n" in text
    assert read_yaml_cases(path)[0].input == f"first\nsecond\n{long_line}"


@pytest.mark.parametrize("row", FIXTURE["yamlStyles"], ids=lambda row: row["why"])
def test_writes_the_style_of_the_shared_fixtures(tmp_path: Path, row: dict[str, Any]) -> None:
    path = tmp_path / "draft.yaml"

    write_cases(path, [{"id": "a", "input": row["text"]}])

    written = path.read_text("utf-8")
    if row["style"] == "plain":
        assert f"input: {row['text']}\n" in written
    else:
        # A block has a chomping sign at most, never an indentation indicator.
        header = r"^ +input: \|[-+]?$" if row["style"] == "block" else r'^ +input: "'
        assert re.search(header, written, re.MULTILINE)
    assert read_yaml_cases(path)[0].input == row["text"]


def test_writes_an_object_that_appears_twice_twice_with_no_anchor_and_no_alias(
    tmp_path: Path,
) -> None:
    shared = {"a": [1, 2], "b": "x"}
    path = tmp_path / "draft.yaml"

    write_cases(
        path, [{"id": "one", "input": shared, "expected": shared}, {"id": "two", "input": shared}]
    )

    text = path.read_text("utf-8")
    assert not any(mark in text for mark in ("&", "*", "<<"))
    assert [case.input for case in read_yaml_cases(path)] == [shared, shared]


@pytest.mark.parametrize("char", FIXTURE["escapedCharacters"], ids=repr)
def test_escapes_the_character_that_another_yaml_reader_could_misread(
    tmp_path: Path, char: str
) -> None:
    path = tmp_path / "draft.yaml"

    write_cases(path, [{"id": "a", "input": f"x{char}y"}])

    assert char not in path.read_text("utf-8")
    assert read_yaml_cases(path)[0].input == f"x{char}y"


TRICKY = [
    "2001-12-14",
    "2001-12-14t21:59:43.10-05:00",
    "2001-1-1",
    "1e3",
    "010",
    "0x1F",
    "0o17",
    ".inf",
    "-.INF",
    ".nan",
    "+1",
    "-",
    "- item",
    "?",
    "? x",
    "! tag",
    "&anchor",
    "*alias",
    "|",
    ">",
    "%",
    "@x",
    "`x",
    "a: b",
    "a #b",
    "# comment",
    "[a]",
    "{a: b}",
    "yes",
    "No",
    "ON",
    "off",
    "y",
    "N",
    "true",
    "False",
    "null",
    "Null",
    "~",
    "=",
    "<<",
    "",
    " ",
    "  leading",
    "trailing  ",
    "\t",
    "tab\tinside",
    "new\nline",
    "new\r\nline",
    "cr\rline",
    "\n",
    "\n\ntrailing newlines\n\n",
    " starts with space\nsecond",
    "ends with space \nsecond",
    "\u0085",
    "a\u2028b",
    "a\u2029b",
    "\ufeff",
    "a\ufeffb",
    "\u0001",
    "\u007f",
    "\u00a0",
    "caf\u00e9",
    "\U0001f600",
    '"quoted"',
    "it's",
    "back\\slash",
    "12345678901234567890",
    "1_000",
    "Infinity",
    "NaN",
    "null\nsecond line",
    "2001-12-14\nsecond line",
]


@pytest.mark.parametrize("text", TRICKY, ids=repr)
def test_reads_back_the_text_as_the_same_text(tmp_path: Path, text: str) -> None:
    path = tmp_path / "draft.yaml"
    metadata = {text if text else "empty": text, "plain": "x"}

    write_cases(
        path, [{"id": "a", "input": [text, {text: text}], "expected": text, "metadata": metadata}]
    )

    (read,) = read_yaml_cases(path)
    assert read.input == [text, {text: text}]
    assert read.expected == text
    assert read.metadata == metadata


@pytest.mark.parametrize(
    "value",
    [
        0,
        1,
        -1,
        0.1,
        -0.5,
        1.5e300,
        5e-324,
        1e21,
        1e-7,
        2**53 - 1,
        2**53,
        2**53 + 2,
        -(2**53),
        1e16,
        123456789012345680000.0,
        1.7976931348623157e308,
        2**60,
        2**53 + 1,
        2**63 - 1,
    ],
    ids=repr,
)
def test_reads_back_the_number_as_the_same_number(tmp_path: Path, value: float) -> None:
    path = tmp_path / "draft.yaml"

    write_cases(path, [{"id": "a", "input": value, "expected": [value]}])

    (read,) = read_yaml_cases(path)
    # A whole number that no double holds comes back as the double: the readers refuse the other.
    assert canonical_json(read.input) == canonical_json(value)
    assert canonical_json(read.expected) == canonical_json([value])


@pytest.mark.parametrize(
    ("value", "text"),
    [
        (2**53 - 1, "9007199254740991"),
        (2**53, "9007199254740992"),
        (2**60, "1152921504606846976"),
        (2**63 - 1, "9.223372036854776e+18"),
        (float(2**60), "1.152921504606847e+18"),
    ],
    ids=["safe", "2^53", "2^60 is a double", "2^63-1 is no double", "a float"],
)
def test_writes_an_integer_that_a_double_holds_as_an_integer_and_another_as_a_float(
    tmp_path: Path, value: float, text: str
) -> None:
    path = tmp_path / "draft.yaml"

    write_cases(path, [{"id": "a", "input": value}])

    assert f"input: {text}\n" in path.read_text("utf-8")


def test_writes_the_deepest_row_that_a_case_file_may_have_and_refuses_one_level_more(
    tmp_path: Path,
) -> None:
    fits = tmp_path / "fits.yaml"

    write_cases(fits, [{"id": "a", "input": _nested(61)}])
    with pytest.raises(TypeError) as caught:
        write_cases(tmp_path / "deep.yaml", [{"id": "a", "input": _nested(62)}])

    assert read_yaml_cases(fits)[0].input == _nested(61)
    assert str(caught.value) == "write_cases rows: row 1: nested deeper than 64 levels"
    assert not (tmp_path / "deep.yaml").exists()


def test_names_the_parser_that_is_missing_and_leaves_no_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _hide_ruamel(monkeypatch)
    # The YAML-only module is lazy; start its import again with the peer absent.
    monkeypatch.delitem(sys.modules, "evalmany.cases._yaml_write", raising=False)
    path = tmp_path / "draft.yaml"

    with pytest.raises(ImportError, match=r"pip install evalmany-cases\[yaml\]"):
        write_cases(path, [{"id": "a", "input": "x"}])

    assert not path.exists()


_TEXT = st.text(
    alphabet=st.one_of(
        st.sampled_from(list("\n\r\t\"'\\:# -.0\u00e9\U0001f600\u2028\u0085\ufeff\u0001\u007f")),
        st.characters(codec="utf-8"),
    ),
    max_size=8,
)
_LEAVES = st.one_of(
    _TEXT,
    st.floats(allow_nan=False, allow_infinity=False),
    st.integers(min_value=-(2**63), max_value=2**63),
    st.booleans(),
    st.none(),
)
_VALUES = st.recursive(
    _LEAVES,
    lambda children: st.lists(children, max_size=4) | st.dictionaries(_TEXT, children, max_size=4),
    max_leaves=12,
)


@settings(max_examples=150, deadline=None, derandomize=True)
@given(_VALUES, _VALUES)
def test_survives_a_property_test_of_text_numbers_arrays_and_objects(
    value: Any, expected: Any
) -> None:
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "draft.yaml"

        write_cases(path, [{"id": "a", "input": value, "expected": expected}])

        (read,) = read_yaml_cases(path)
        assert canonical_json(read.input) == canonical_json(value)
        assert canonical_json(read.expected) == canonical_json(expected)
