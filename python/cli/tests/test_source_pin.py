"""An editable source CLI resolves its action pin without changing the release placeholder."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

from trialkit.cli import _version, main

ROOT = Path(__file__).resolve().parents[3]
WORKFLOW = Path(".github/workflows/trialkit.yml")


def test_editable_init_uses_checkout_commit(tmp_path: Path) -> None:
    assert _version.ACTION_COMMIT == "__TRIALKIT_ACTION_COMMIT__"
    commit = subprocess.run(
        ["git", "rev-parse", "--verify", "HEAD^{commit}"],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    ).stdout.strip()
    subprocess.run(
        ["git", "cat-file", "-e", f"{commit}:action/action.yml"],
        cwd=ROOT,
        check=True,
        timeout=30,
    )
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "from trialkit.cli import main; raise SystemExit(main())",
            "init",
            "--dir",
            str(tmp_path),
            "--yes",
            "--pm",
            "pip",
            "--ci",
            "github",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert f"lzehrung/trialkit/action@{commit}" in (tmp_path / WORKFLOW).read_text(encoding="utf-8")


def test_gitless_editable_init_explains_how_to_get_a_pin(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    source = tmp_path / "outside/python/cli/src/trialkit/cli/_version.py"
    monkeypatch.setattr(_version, "__file__", str(source))
    args = ["init", "--dir", str(tmp_path / "project"), "--yes", "--pm", "pip"]
    assert main([*args, "--ci", "github"]) == 1
    error = capsys.readouterr().err
    assert "Git checkout" in error
    assert "build" in error
    assert not (tmp_path / "project" / WORKFLOW).exists()
    assert main([*args, "--ci", "none"]) == 0
