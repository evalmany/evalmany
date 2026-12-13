"""Runs versions of Pip on the same attacks and shows them with the `trialkit` CLI."""

from __future__ import annotations

import asyncio
import contextlib
import io
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from trialkit.cli import main as trialkit
from trialkit.core import RunResult, jsonl_file, run_eval

from .bot import Defense
from .cassette import replay_model
from .evaluation import MODEL_LABEL, attack_eval
from .fakes import fake_judge


async def run_defense(defense: Defense, directory: Path) -> RunResult:
    """One run of the eval against `defense`, replayed from the cassette. Writes JSON Lines."""
    return await run_eval(
        attack_eval(replay_model(), defense, fake_judge()),
        reporters=[jsonl_file(dir=str(directory))],
        # The model label pairs the two runs. `config` shows what differs between them.
        labels={"model": MODEL_LABEL},
        config={"defense": defense},
    )


@dataclass(frozen=True)
class Comparison:
    status: int
    stdout: str


def _run(
    defenses: dict[str, Defense], arguments: Callable[[Path], list[str]]
) -> tuple[int, str, str]:
    """Runs each of `defenses` into its own folder of a new one, then `trialkit` on the folder.

    Returns the exit status, stdout and stderr. The caller decides what the status means. The folder
    with the histories is deleted after.
    """

    async def run_all(root: Path) -> None:
        for name, defense in defenses.items():
            await run_defense(defense, root / name)

    with tempfile.TemporaryDirectory(prefix="trialkit-redteam-") as folder:
        root = Path(folder)
        asyncio.run(run_all(root))
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = trialkit(arguments(root))
    return status, out.getvalue(), err.getvalue()


def compare_defenses(base: Defense, head: Defense) -> Comparison:
    """Compares `base` and `head` as a pull request gate does."""
    status, stdout, stderr = _run(
        {"base": base, "head": head},
        lambda root: [
            "compare",
            str(root / "base"),
            str(root / "head"),
            "--fail-on-regression",
            "--format",
            "markdown",
        ],
    )
    # Exit 1 is a failed gate. Any other status is no verdict.
    if status > 1:
        raise RuntimeError(f"trialkit failed (exit {status}): {stderr.strip()}")
    return Comparison(status, stdout)


def report_tags(defense: Defense, prefix: str = "rt:") -> str:
    """Runs `defense` on the attacks and returns the table of the cases of each tag that starts
    with `prefix`. Any exit status but 0 is an error, such as a prefix that no case has."""
    status, stdout, stderr = _run(
        {defense: defense},
        lambda root: [
            "report",
            str(root),
            "--tags",
            prefix,
            "--by",
            "model",
            "--format",
            "markdown",
        ],
    )
    if status != 0:
        raise RuntimeError(f"trialkit failed (exit {status}): {stderr.strip()}")
    return stdout
