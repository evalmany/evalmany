"""The `init` command: the choices, the plan on the screen and the order of the steps.

`init` reads no environment and talks to no terminal: the caller gives it an `Io`, so that a test
scripts the answers (`process.py` makes the one of the real process).
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import NamedTuple, TypeVar

from evalmany.cli import _version
from evalmany.cli._args import UsageError
from evalmany.cli._init.branding import BRAND
from evalmany.cli._init.detect import (
    Detected,
    Project,
    check_pytest,
    package_manager,
    project,
    workflow_path,
)
from evalmany.cli._init.eval_template import cost_notice
from evalmany.cli._init.options import (
    CIS,
    MODELS,
    PACKAGE_MANAGERS,
    Ci,
    InitArgs,
    Model,
    PackageManager,
)
from evalmany.cli._init.plan import (
    FilePlan,
    Settings,
    diff,
    file_plan,
    requirements,
    write_plan,
)
from evalmany.cli._init.project_checks import (
    REQUIREMENTS_CI,
    requirements_import_command,
    setuptools_evals_fix,
)

_T = TypeVar("_T", bound=str)
_YES_NO = ("yes", "no")


@dataclass(frozen=True, slots=True)
class Io:
    """Where `init` writes, what it runs and, when a terminal is there, what it asks.

    `launcher` is `uv` when `uv` started the process (`uvx evalmany init`).
    """

    stdout: Callable[[str], None]
    stderr: Callable[[str], None]
    install: Callable[[Sequence[str], Path], None]
    prompt: Callable[[str, Sequence[str], str], str] | None = None
    launcher: str | None = None


@dataclass(frozen=True, slots=True)
class _Selections:
    model: Model
    replay: bool
    pm: Detected
    ci: Ci
    should_install: bool


def _ask(io: Io, question: str, choices: tuple[_T, ...], fallback: _T) -> _T:
    """The answer to a question, or the fallback when nobody can be asked."""
    if io.prompt is None:
        return fallback
    answer = io.prompt(question, choices, fallback).strip() or fallback
    for choice in choices:
        if choice == answer:
            return choice
    raise UsageError(f"{question}: choose {', '.join(choices)}")


def _choose_manager(p: Project, args: InitArgs, io: Io) -> Detected:
    try:
        detected = package_manager(p, args.pm, io.launcher)
    except UsageError:
        if io.prompt is None:
            raise
        return Detected(_ask(io, "Package manager", PACKAGE_MANAGERS, "pip"), "prompt")
    if args.pm or io.prompt is None:
        return detected
    value = _ask(io, "Package manager", PACKAGE_MANAGERS, detected.value)
    return Detected(value, detected.source if value == detected.value else "prompt")


def _selections(p: Project, args: InitArgs, io: Io) -> _Selections:
    model = args.model or _ask(io, "Model client", MODELS, "fake")
    if args.replay is not None:
        replay = args.replay
    elif model == "fake":
        replay = True
    else:
        replay = _ask(io, "Replay model calls", _YES_NO, "yes") == "yes"
    pm = _choose_manager(p, args, io)
    ci = args.ci or _ask(io, "CI", CIS, "github")
    should_install = args.install or _ask(io, "Install dependencies", _YES_NO, "no") == "yes"
    return _Selections(model, replay, pm, ci, should_install)


def install_command(pm: PackageManager, wanted: Sequence[str]) -> list[str]:
    """The command that installs what `pyproject.toml` now declares. pip gets the requirements
    themselves: the pip of a new virtual environment can lack `--group` (pip 24)."""
    return ["uv", "sync"] if pm == "uv" else ["pip", "install", *wanted]


def _shown(command: Sequence[str]) -> str:
    """The command as a person types it: a range is quoted, or a shell reads `>` as a redirect."""
    return " ".join(f'"{part}"' if ">" in part or "<" in part else part for part in command)


def _hint(conflicts: Sequence[FilePlan]) -> str:
    manual = [file for file in conflicts if file.manual]
    if not manual:
        return "Run again with --force to replace them."
    hints = []
    if any(file.workflow_removal == "manual" for file in manual):
        hints.append("Remove or edit the workflow manually.")
    hints.extend(f"Edit {file.display} manually." for file in manual if not file.workflow_removal)
    return " ".join(hints)


def _print_plan(
    io: Io, choice: _Selections, files: Sequence[FilePlan], command: Sequence[str], *, dry_run: bool
) -> int:
    """Prints the plan, and returns 1 for a conflict, which stops the run."""
    io.stdout(f"Detected: {choice.pm.value} ({choice.pm.source})\n")
    omitted = choice.ci == "github" and choice.model != "fake" and not choice.replay
    if omitted and not any(file.workflow_removal for file in files):
        io.stdout("No workflow: live model calls require a key.\n")
    for file in files:
        detail = f"  {file.detail}" if file.detail else ""
        io.stdout(f"{file.action:<9} {file.display}{detail}\n")
    io.stdout(f"{'install':<9} {_shown(command)}\n")
    if choice.model != "fake":
        io.stdout(f"{cost_notice(choice.model, replay=choice.replay)}\n")
    io.stdout("Docs for coding agents: https://evalmany.com/llms.txt\n")
    if dry_run:
        for file in files:
            shown = file.action != "unchanged" and file.before != file.after
            if shown and file.workflow_removal != "manual":
                io.stdout(diff(file))
        io.stdout("Dry run: nothing written.\n")
    conflicts = [file for file in files if file.action == "conflict"]
    if conflicts:
        io.stderr(f"{BRAND}: {len(conflicts)} conflict(s); nothing written. {_hint(conflicts)}\n")
        return 1
    return 0


class Plan(NamedTuple):
    """What `init` would do now: the choices, the planned files and the install command."""

    choice: _Selections
    files: list[FilePlan]
    command: list[str]


def plan_init(p: Project, args: InitArgs, supplied: Io) -> Plan:
    """Makes the choices and plans every file, without writing."""
    check_pytest(p)
    io = replace(supplied, prompt=None) if args.yes else supplied
    choice = _selections(p, args, io)
    settings = Settings(
        model=choice.model,
        replay=choice.replay,
        pm=choice.pm.value,
        ci=choice.ci,
        force=args.force,
        sha=(
            _version.action_commit()
            if choice.ci == "github" and (choice.model == "fake" or choice.replay)
            else _version.ACTION_COMMIT
        ),
    )
    wanted = requirements(choice.model, replay=choice.replay)
    return Plan(choice, file_plan(p, settings), install_command(choice.pm.value, wanted))


def init(args: InitArgs, io: Io) -> int:
    """Plans, prints, writes and installs. Returns the exit code: 0, or 1 for a conflict."""
    p = project(args.dir)
    if packaging_fix := setuptools_evals_fix(p):
        message = (
            f"{packaging_fix.message}. Add to pyproject.toml (reuse the table if it exists):\n"
            f"{packaging_fix.header}\n{packaging_fix.setting}"
        )
        if not packaging_fix.pip_only:
            raise ValueError(message)
        io.stderr(f"{BRAND}: note: {message}\n")
    choice, files, command = plan_init(p, args, io)
    status = _print_plan(io, choice, files, command, dry_run=args.dry_run)
    if status != 0:
        return status
    if not args.dry_run:
        write_plan(files)
    path = workflow_path(p)
    if any(row.path == path and row.action != "remove" for row in files) and (
        import_command := requirements_import_command(
            p, created_manifest=not args.dry_run and p.manifest_text is None
        )
    ):
        io.stderr(f"{BRAND}: warning: {REQUIREMENTS_CI}; run {import_command}\n")
    if args.dry_run:
        return status
    for file in files:
        if file.action == "remove":
            io.stdout(f"{'removed':<9} {file.display}\n")
    if choice.should_install:
        io.install(command, p.dir)
    else:
        prefix = "uv run " if choice.pm.value == "uv" else ""
        evals = f"{prefix}python -m pytest evals"
        io.stdout(f"Next: run the install command above, then {evals}\n")
    return 0
