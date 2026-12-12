"""Runs two versions of Pip on the same attacks and compares them with the `trialkit` CLI."""

from __future__ import annotations

import asyncio
import contextlib
import io
import tempfile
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


def compare_defenses(base: Defense, head: Defense) -> Comparison:
    """Compares `base` and `head` as a pull request gate does. The histories are deleted after."""

    async def run_both(root: Path) -> None:
        await run_defense(base, root / "base")
        await run_defense(head, root / "head")

    with tempfile.TemporaryDirectory(prefix="trialkit-redteam-") as folder:
        root = Path(folder)
        asyncio.run(run_both(root))
        out = io.StringIO()
        arguments = ["compare", str(root / "base"), str(root / "head")]
        with contextlib.redirect_stdout(out):
            status = trialkit([*arguments, "--fail-on-regression", "--format", "markdown"])
    # Exit 1 is a failed gate. Any other status is no verdict.
    if status > 1:
        raise RuntimeError(f"trialkit compare failed with exit {status}")
    return Comparison(status, out.getvalue())
