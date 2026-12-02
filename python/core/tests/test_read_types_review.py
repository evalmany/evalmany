"""History discovery refuses nonregular files before opening them."""

from __future__ import annotations

import os
import stat
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from python.core.tests.support import SPEC
from trialkit.core import _read as reader
from trialkit.core import read_runs
from trialkit.core.internal import discover_jsonl_files


def test_directory_skips_pipes_and_pipe_symlinks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    normal = tmp_path / "normal.jsonl"
    normal.write_bytes((SPEC / "fixtures/read-runs/clean.jsonl").read_bytes())
    pipes = {str(tmp_path / name) for name in ("pipe.jsonl", "pipe-link.jsonl")}
    broken = str(tmp_path / "broken.jsonl")
    real_stat = os.stat
    real_read = reader._read_file_runs
    opened: list[str] = []

    def entry_stat(path: Any, *args: Any, **kwargs: Any) -> os.stat_result:
        text = os.fspath(path)
        if text in pipes:
            return os.stat_result((stat.S_IFIFO, 0, 0, 0, 0, 0, 0, 0, 0, 0))
        if text == broken:
            raise FileNotFoundError("broken link target")
        return real_stat(path, *args, **kwargs)

    def track_read(file: str, *args: Any) -> Any:
        opened.append(Path(file).name)
        assert file not in pipes, "a nonregular .jsonl entry reached the history opener"
        return real_read(file, *args)

    # Windows has no os.mkfifo. Substitute only walk's names and stat's target mode; the public
    # reader still opens and parses the real normal history and reports the broken-link problem.
    monkeypatch.setattr(
        os,
        "walk",
        lambda *_args, **_kwargs: [
            (str(tmp_path), [], ["normal.jsonl", "pipe.jsonl", "pipe-link.jsonl", "broken.jsonl"])
        ],
    )
    monkeypatch.setattr(os, "stat", entry_stat)
    monkeypatch.setattr(reader, "_read_file_runs", track_read)
    found = list(read_runs([tmp_path]))
    assert opened == ["broken.jsonl", "normal.jsonl"]
    assert len(found[1].runs) == 1
    assert found[1].problems == []
    assert len(found[0].problems) == 1
    assert found[0].problems[0].reason.startswith("cannot read the file (")


def test_native_fifo_discovery(tmp_path: Path) -> None:
    make_fifo = getattr(os, "mkfifo", None)
    if make_fifo is None:
        pytest.skip("this platform has no os.mkfifo; the target-mode seam is tested separately")
    normal = tmp_path / "normal.jsonl"
    normal.write_bytes((SPEC / "fixtures/read-runs/clean.jsonl").read_bytes())
    pipe = tmp_path / "pipe.jsonl"
    make_fifo(pipe)
    (tmp_path / "pipe-link.jsonl").symlink_to(pipe)
    assert discover_jsonl_files([tmp_path]) == [str(normal)]


@pytest.mark.skipif(sys.platform != "win32", reason="directory junctions are Windows-specific")
def test_discovery_does_not_enter_directory_junctions(tmp_path: Path) -> None:
    root = tmp_path / "tree"
    root.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "external.jsonl").write_text("{}", encoding="utf-8")
    junction = root / "junction"
    subprocess.run(
        ["cmd.exe", "/d", "/c", "mklink", "/J", str(junction), str(outside)],
        check=True,
        capture_output=True,
        timeout=15,
    )
    assert junction.is_dir()
    assert not junction.is_symlink()
    nested = root / "nested"
    nested.mkdir()
    regular = nested / "regular.jsonl"
    regular.write_text("{}", encoding="utf-8")
    assert discover_jsonl_files([root]) == [str(regular)]
