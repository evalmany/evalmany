"""Versioned JSON files have atomic replacement, useful errors and portable LF bytes."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import pytest

from trialkit.replay import Cassette, read_cassette, write_cassette


def cassette(body: object = "二\n✓") -> Cassette:
    return [
        {
            "request": {"method": "GET", "url": "https://model.test/v1"},
            "responses": [{"status": 200, "body": body}],
        }
    ]


def test_creates_parent_folders_two_space_json_lf_and_replaces_atomically(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "new" / "cassette.json"
    write_cassette(path, cassette())
    previous = path.read_bytes()
    assert b"\r" not in previous
    assert previous.endswith(b"\n")
    assert not previous.endswith(b"\n\n")
    assert b'\n    {\n      "request": {' in previous
    assert read_cassette(path) == cassette()
    replace = os.replace
    seen: list[Path] = []

    def observe(source: str | os.PathLike[str], destination: str | os.PathLike[str]) -> None:
        draft = Path(source)
        assert path.read_bytes() == previous
        assert draft.parent == path.parent
        assert read_cassette(draft) == cassette("new")
        seen.append(draft)
        replace(source, destination)

    monkeypatch.setattr("trialkit.replay._files.os.replace", observe)
    write_cassette(path, cassette("new"))
    assert read_cassette(path) == cassette("new")
    assert seen
    assert not seen[0].exists()


def test_bom_and_javascript_numbers_round_trip(tmp_path: Path) -> None:
    path = tmp_path / "bom.json"
    write_cassette(
        path,
        cassette(
            {"zero": -0.0, "big": 12345678901234567890, "huge": float("inf"), "bom": "a\ufeffb"}
        ),
    )
    text = path.read_bytes()
    assert b'"zero": 0' in text
    assert b'"big": 12345678901234567000' in text
    assert b'"huge": null' in text
    path.write_bytes(b"\xef\xbb\xbf" + text)
    assert read_cassette(path) == cassette(
        {"zero": 0, "big": float(12345678901234567890), "huge": None, "bom": "a\ufeffb"}
    )


def test_reads_overflowing_response_numbers_as_plain_nulls(tmp_path: Path) -> None:
    path = tmp_path / "overflow.json"
    expected = cassette({"huge": None})
    write_cassette(path, expected)
    path.write_bytes(path.read_bytes().replace(b'"huge": null', b'"huge": 1e400'))

    assert read_cassette(path) == expected


def test_file_layout_preserves_escaped_strings_numeric_keys_and_empty_containers(
    tmp_path: Path,
) -> None:
    path = tmp_path / "layout.json"
    value = cassette({"10": [], "2": {}, "text": 'a"b\\c\n[{:,}]'})
    write_cassette(path, value)
    assert read_cassette(path) == value
    assert (
        b'            "2": {},\n'
        b'            "10": [],\n'
        rb'            "text": "a\"b\\c\n[{:,}]"'
        b"\n"
    ) in path.read_bytes()


@pytest.mark.parametrize("operation", ["validation", "serialization", "replace", "write"])
def test_failures_preserve_the_previous_file_and_remove_draft(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str
) -> None:
    path = tmp_path / "kept.json"
    write_cassette(path, cassette("old"))
    previous = path.read_bytes()
    value: Any = cassette("new")
    if operation == "validation":
        value[0]["responses"] = []
    elif operation == "serialization":
        value[0]["responses"][0]["body"] = object()
    elif operation == "replace":

        def fail_replace(*args: object) -> None:
            raise OSError("replace failed")

        monkeypatch.setattr("trialkit.replay._files.os.replace", fail_replace)
    else:
        original = Path.open

        class Broken:
            def __enter__(self) -> Broken:
                return self

            def __exit__(self, *args: object) -> None:
                return None

            def write(self, content: bytes) -> None:
                raise OSError("write failed")

        def fail_write(self: Path, *args: Any, **kwargs: Any) -> Any:
            if self.suffix == ".tmp":
                self.touch()
                return Broken()
            return original(self, *args, **kwargs)

        monkeypatch.setattr(Path, "open", fail_write)
    with pytest.raises((OSError, TypeError, ValueError)):
        write_cassette(path, value)
    assert path.read_bytes() == previous
    assert list(tmp_path.iterdir()) == [path]


def test_cleanup_failure_names_the_draft_and_keeps_original_cause(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "kept.json"
    write_cassette(path, cassette())
    original = OSError("replace failed")

    def fail_replace(*args: object) -> None:
        raise original

    def fail_unlink(self: Path, *, missing_ok: bool = False) -> None:
        raise PermissionError("cannot unlink")

    monkeypatch.setattr("trialkit.replay._files.os.replace", fail_replace)
    monkeypatch.setattr(Path, "unlink", fail_unlink)
    with pytest.raises(OSError, match="cannot remove temporary cassette") as caught:
        write_cassette(path, cassette("new"))
    assert caught.value.__cause__ is original
    (draft,) = tmp_path.glob("*.tmp")
    assert str(draft) in str(caught.value)
    assert read_cassette(path) == cassette()


@pytest.mark.parametrize("path", ["", None, 3])
def test_rejects_bad_paths_at_creation(path: Any) -> None:
    with pytest.raises(TypeError, match="path"):
        read_cassette(path)
    with pytest.raises(TypeError, match="path"):
        write_cassette(path, [])


def test_missing_directory_and_invalid_json_keep_useful_error_classes(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        read_cassette(tmp_path / "missing.json")
    with pytest.raises((IsADirectoryError, PermissionError)):
        read_cassette(tmp_path)
    path = tmp_path / "invalid.json"
    path.write_bytes(b'{"version":1,')
    with pytest.raises(ValueError, match="not valid JSON") as caught:
        read_cassette(path)
    assert str(path) in str(caught.value)
    assert isinstance(caught.value.__cause__, ValueError)
