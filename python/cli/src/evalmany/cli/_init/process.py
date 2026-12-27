"""The `Io` of the real process: its streams, its terminal and its installer.

This is the only place of `init` that reads the environment or asks a person. The variable `UV` is
set by `uv` and `uvx` for the commands that they start, so it names the launcher.
"""

from __future__ import annotations

import os
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path

from evalmany.cli._init.command import Io
from evalmany.cli._output import _write


def _stdout(text: str) -> None:
    _write(sys.stdout, text)


def _stderr(text: str) -> None:
    _write(sys.stderr, text)


def _ask(question: str, choices: Sequence[str], default: str) -> str:
    try:
        return input(f"{question} ({'/'.join(choices)}) [{default}]: ")
    except EOFError:
        return ""


def _install(command: Sequence[str], cwd: Path) -> None:
    try:
        result = subprocess.run(command, cwd=cwd, check=False)
    except OSError as error:
        raise RuntimeError(f"{' '.join(command)} could not run: {error}") from error
    if result.returncode != 0:
        raise RuntimeError(f"{' '.join(command)} failed ({result.returncode})")


def process_io() -> Io:
    """Questions only when both input and output are terminals, as `--yes` aside."""
    interactive = bool(sys.stdin and sys.stdin.isatty() and sys.stdout.isatty())
    return Io(
        stdout=_stdout,
        stderr=_stderr,
        install=_install,
        prompt=_ask if interactive else None,
        launcher="uv" if os.environ.get("UV") else None,
    )
