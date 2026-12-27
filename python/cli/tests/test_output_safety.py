"""Report output must not replace any discovered source file."""

from __future__ import annotations

import json
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import main

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
FIXTURE = json.loads((ROOT / "output-aliases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize(
    ("command", "alias"),
    [(command, alias) for alias in FIXTURE["aliases"] for command in ("report", "compare")],
)
def test_source_bytes_survive(
    command: str,
    alias: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    symlink: Callable[[Path, Path, str], None],
) -> None:
    source = tmp_path / "history.jsonl"
    before = (ROOT / "replay-reports/passed.jsonl").read_bytes()
    source.write_bytes(before)
    head = tmp_path / "head.txt"
    head.write_bytes(before.replace(b'"recorded"', b'"head"'))
    (tmp_path / "child").mkdir()
    output = str(source)
    input_path = str(source)
    absent = dangling = None
    match alias:
        case "same-path":
            pass
        case "second-spelling":
            output = f"{tmp_path}/child/../history.jsonl"
        case "hard-link":
            output = str(tmp_path / "alias.html")
            os.link(source, output)
        case "live-symlink":
            link = tmp_path / "alias.html"
            symlink(source, link, "file")
            output = str(link)
        case "directory-input":
            input_path = str(tmp_path)
        case "dangling-entry" | "dangling-target" | "dangling-parent":
            input_path = str(tmp_path)
            absent = tmp_path / "missing"
            dangling = tmp_path / "dangling.jsonl"
            symlink(absent, dangling, "file")
            output = str(
                dangling
                if alias == "dangling-entry"
                else absent
                if alias == "dangling-target"
                else absent / "report.md"
            )
        case "dangling-chain":
            input_path = str(tmp_path)
            real = tmp_path / "real"
            parent = real / "nested"
            parent.mkdir(parents=True)
            symlink(parent, tmp_path / "through", "dir")
            symlink(Path("../missing"), parent / "second", "file")
            dangling = tmp_path / "dangling.jsonl"
            symlink(Path("through/second"), dangling, "file")
            absent = real / "missing"
            output = str(absent)
        case _:
            pytest.fail(f"unknown output alias fixture: {alias}")
    link_before = os.readlink(dangling) if dangling is not None else None
    args = [
        command,
        input_path,
        *([str(head)] if command == "compare" else []),
        "--format",
        "json",
        "--out",
        output,
    ]
    assert main(args) == 2
    assert "--out" in capsys.readouterr().err
    assert source.read_bytes() == before
    if absent is not None:
        assert not absent.exists()
        assert not Path(output).exists()
    if dangling is not None:
        assert os.readlink(dangling) == link_before


@pytest.mark.skipif(os.name != "nt", reason="requires Win32 path resolution")
@pytest.mark.parametrize("row", FIXTURE["windowsDangling"], ids=lambda row: row["out"])
def test_protects_a_dangling_windows_target(
    row: dict[str, str],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    symlink: Callable[[Path, Path, str], None],
) -> None:
    data = (ROOT / "replay-reports/passed.jsonl").read_bytes()
    source = tmp_path / "history.jsonl"
    source.write_bytes(data)
    link = tmp_path / "dangling.jsonl"
    symlink(Path(row["target"]), link, "file")
    assert str(link.readlink()) == row["target"]
    assert not link.exists()

    code = main(["report", str(tmp_path), "--format", "json", "--out", str(tmp_path / row["out"])])
    error = capsys.readouterr().err
    assert code == 2, error
    assert "--out" in error
    assert {entry.name for entry in tmp_path.iterdir()} == {"dangling.jsonl", "history.jsonl"}
    assert str(link.readlink()) == row["target"]
    assert source.read_bytes() == data


@pytest.mark.parametrize("row", FIXTURE["waived"], ids=lambda row: row["name"])
def test_waived_input_path(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    if row.get("windows") and os.name != "nt":
        pytest.skip("requires Win32 path resolution")
    data = (ROOT / "replay-reports/passed.jsonl").read_bytes()
    head = tmp_path / "head.jsonl"
    head.write_bytes(data)
    base = tmp_path / row["base"]
    output = tmp_path / row["out"]
    if row.get("verbatim") == "base":
        base = Path("\\\\?\\" + str(base))
    if row.get("verbatim") == "out":
        output = Path("\\\\?\\" + str(output))
    code = main(
        [
            "compare",
            str(base),
            str(head),
            "--allow-missing-base",
            "--format",
            "json",
            "--out",
            str(output),
        ]
    )
    assert code == row["exit"], capsys.readouterr().err
    assert head.read_bytes() == data
    names = {entry.name for entry in tmp_path.iterdir()}
    if row["exit"] == 2:
        error = capsys.readouterr().err
        assert "--out" in error
        if row.get("verbatim"):
            assert "verbatim" in error
        assert names == {"head.jsonl"}
    else:
        assert json.loads(output.read_text(encoding="utf-8"))["failed"] is False
        # A case-insensitive filesystem can also look up the output under the absent spelling.
        assert row["base"] not in names


def test_separate_report_twice_beside_a_dangling_input_link(
    tmp_path: Path, symlink: Callable[[Path, Path, str], None]
) -> None:
    (tmp_path / "history.jsonl").write_bytes((ROOT / "replay-reports/passed.jsonl").read_bytes())
    output = tmp_path / "report.md"
    missing = tmp_path / "missing.jsonl"
    link = tmp_path / "dangling.jsonl"
    symlink(missing, link, "file")
    link_before = os.readlink(link)
    for _ in range(2):
        assert main(["report", str(tmp_path), "--format", "markdown", "--out", str(output)]) == 0
    assert not missing.exists()
    assert os.readlink(link) == link_before
    assert "probe" in output.read_text(encoding="utf-8")


def test_uncertain_input_identity_refuses_file_output(
    tmp_path: Path,
    symlink: Callable[[Path, Path, str], None],
    capsys: pytest.CaptureFixture[str],
) -> None:
    inputs = tmp_path / "hist"
    inputs.mkdir()
    valid = inputs / "valid.jsonl"
    data = (ROOT / "replay-reports/passed.jsonl").read_bytes()
    valid.write_bytes(data)
    row = FIXTURE["cycle"]
    link = inputs / row["link"]
    symlink(Path(row["link"]), link, "file")
    link_before = os.readlink(link)

    args = ["report", str(inputs), "--format", "json", "--out"]
    assert main([*args, "-"]) == 0
    stdout = capsys.readouterr()
    assert "probe" in stdout.out
    assert row["link"] in stdout.err

    assert main([*args, str(tmp_path / row["out"])]) == 1
    error = capsys.readouterr().err
    assert "--out" in error
    assert "could not verify" in error
    assert "--out -" in error
    assert list(tmp_path.iterdir()) == [inputs]
    assert valid.read_bytes() == data
    assert os.readlink(link) == link_before


@pytest.mark.skipif(os.name != "nt", reason="requires Windows drive letters")
def test_waives_an_absent_drive_when_writing_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    roots = (Path(f"{letter}:/") for letter in "ZYXWVUTSRQPONMLKJIHGF")
    drive = next((root for root in roots if not root.exists()), None)
    if drive is None:
        pytest.skip("no absent drive letter is available")
    head = tmp_path / "head.jsonl"
    head.write_bytes((ROOT / "replay-reports/passed.jsonl").read_bytes())
    base = drive / "history" / "baseline.jsonl"
    out = tmp_path / "reports" / "comparison.json"
    code = main(
        [
            "compare",
            str(base),
            str(head),
            "--allow-missing-base",
            "--format",
            "json",
            "--out",
            str(out),
        ]
    )
    assert code == 0, capsys.readouterr().err
    assert json.loads(out.read_text(encoding="utf-8"))["failed"] is False
