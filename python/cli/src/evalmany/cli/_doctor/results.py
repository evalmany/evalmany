"""The results folder: it exists, git ignores it and the history reader reads its files."""

from __future__ import annotations

import subprocess
from pathlib import Path

from evalmany.cli._doctor.check import Check, listed, passed, problem
from evalmany.cli._format import plural
from evalmany.cli._history.decode import projected_files
from evalmany.cli._history.read import _file_warnings
from evalmany.cli._init.detect import Project

_RUN_EVALS = "run your evals, for example python -m pytest evals"


def check_results(p: Project) -> Check:
    """`eval-results/` exists, and the history reader reads each file in it."""
    folder = p.dir / "eval-results"
    if not folder.exists():
        return problem("warn", "results", "no eval-results folder here", _RUN_EVALS)
    if not folder.is_dir():
        return problem(
            "fail",
            "results",
            "eval-results is not a folder",
            "move that file away, then run your evals",
        )
    runs = files = 0
    broken: list[str] = []
    skipped: list[str] = []
    for found, _ in projected_files([str(folder)]):
        files += 1
        runs += len(found.runs)
        name = Path(found.file).relative_to(p.dir).as_posix()
        if found.status in ("unreadable", "unusable"):
            reason = found.problems[0].reason if found.problems else "no reason recorded"
            broken.append(f"{name} is {found.status}: {reason}")
        else:
            skipped.extend(_file_warnings(name, found.problems))
    if broken:
        return problem(
            "fail",
            "results",
            listed(broken),
            "repair or delete the files above; evalmany report cannot use them",
        )
    if files == 0:
        return problem("warn", "results", "no .jsonl file in eval-results", _RUN_EVALS)
    if skipped:
        return problem(
            "warn",
            "results",
            listed(skipped),
            "repair or delete the lines above; evalmany report skips them",
        )
    return passed("results", f"{plural(runs, 'run')} in {plural(files, 'file')}")


def check_gitignore(p: Project) -> Check:
    """Git's own answer: is the `eval-results/` folder itself ignored? Without Git, it cannot
    tell."""
    try:
        status = subprocess.run(
            ["git", "check-ignore", "-q", "--", "eval-results/"],
            cwd=p.dir,
            capture_output=True,
            check=False,
        ).returncode
    except OSError:
        return _unknown("Git is not installed")
    if status == 0:
        return passed("gitignore", "eval-results/ is ignored by git")
    if status == 1:
        return problem(
            "warn",
            "gitignore",
            "eval-results/ is not ignored by git",
            "add eval-results/ to .gitignore",
        )
    return _unknown("Git could not check this folder (is it in a Git repository?)")


def _unknown(reason: str) -> Check:
    return problem(
        "warn",
        "gitignore",
        f"cannot tell whether eval-results/ is ignored: {reason}",
        "install Git and run this in a Git repository, or check .gitignore by hand",
    )
