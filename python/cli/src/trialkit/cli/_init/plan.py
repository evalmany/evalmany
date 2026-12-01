"""The plan of `init`: what each file becomes, how the plan prints, and the atomic write.

The rules are in `spec/init.md`, and the TypeScript command line follows the same ones.
"""

from __future__ import annotations

import os
import re
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Literal

from trialkit.cli._init.detect import Project, read_text, workflow_path
from trialkit.cli._init.eval_template import eval_template
from trialkit.cli._init.gitignore import update_gitignore
from trialkit.cli._init.options import Ci, Model, PackageManager
from trialkit.cli._init.toml_edit import add_requirements
from trialkit.cli._init.workflow import owns_workflow, workflow, workflow_status
from trialkit.cli._version import VERSION

EVAL_FILE = Path("evals") / "test_example_eval.py"

Action = Literal["create", "update", "unchanged", "conflict", "remove"]


@dataclass(frozen=True, slots=True)
class Settings:
    model: Model
    replay: bool
    pm: PackageManager
    ci: Ci
    force: bool
    sha: str


@dataclass(frozen=True, slots=True)
class FilePlan:
    """One row of the plan. `workflow_removal` marks a workflow that init does not write: `force`
    when init may remove it, and `manual` when the user must. `manual` marks any conflict that
    `--force` cannot replace."""

    path: Path
    display: str
    action: Action
    before: str | None
    after: str
    detail: str = ""
    workflow_removal: Literal["force", "manual"] | None = None
    manual: bool = False


def release_range(version: str) -> str:
    """The range of the releases that go with this one: `>=0.1.0,<0.2` for 0.1.0, `>=1.2.3,<2` for
    1.2.3. The distributions of trialkit share their version."""
    match = re.match(r"(\d+)\.(\d+)\.\d+", version)
    if match is None:
        raise ValueError(f"the CLI version {version!r} is not a release")
    major, minor = int(match.group(1)), int(match.group(2))
    upper = f"0.{minor + 1}" if major == 0 else str(major + 1)
    return f">={match.group(0)},<{upper}"


def requirements(model: Model, *, replay: bool) -> list[str]:
    """What the example eval needs besides pytest, which `pytest-trialkit` brings."""
    span = release_range(VERSION)
    result = [f"pytest-trialkit{span}"]
    if model != "fake":
        result.append(f"trialkit-judge{span}")
        if replay:
            result.append(f"trialkit-replay{span}")
    return result


def _display(p: Project, path: Path) -> str:
    return path.relative_to(p.root).as_posix()


@dataclass(frozen=True, slots=True)
class _Target:
    """A file that init may write: its path, its name in the plan and its text now."""

    path: Path
    display: str
    before: str | None


def _target(p: Project, path: Path, before: str | None) -> _Target:
    return _Target(path, _display(p, path), before)


def _planned(target: _Target, after: str, *, update: bool, force: bool) -> FilePlan:
    """A file with the action that its text gives. `update` marks a file that init only adds to."""
    action: Action = "conflict"
    if target.before is None:
        action = "create"
    elif target.before == after:
        action = "unchanged"
    elif update or force:
        action = "update"
    return FilePlan(target.path, target.display, action, target.before, after)


def _omitted_workflow(p: Project, settings: Settings) -> FilePlan | None:
    """The row for a workflow on disk that init does not write (CI is off, or the model is live).

    Only a workflow that init wrote and nobody changed may go: `--force` removes it. Any other file
    at that path is the user's.
    """
    path = workflow_path(p)
    before = read_text(path)
    if before is None:
        return None
    status = workflow_status(before)
    generated = status == "intact" and owns_workflow(before, p)
    live = settings.model != "fake" and not settings.replay
    reason = "live model calls require a key" if live else "CI is disabled"
    if generated:
        detail = f"generated workflow must be removed: {reason}"
    else:
        what = "generated workflow was edited" if status == "edited" else "unrecognized workflow"
        detail = f"{what}; remove or edit it manually: {reason}"
    return FilePlan(
        path,
        _display(p, path),
        "remove" if generated and settings.force else "conflict",
        before,
        "",
        detail,
        "force" if generated else "manual",
        manual=not generated,
    )


def _workflow_row(p: Project, settings: Settings) -> FilePlan | None:
    if settings.ci == "github" and (settings.model == "fake" or settings.replay):
        path = workflow_path(p)
        text = workflow(p, settings.pm, path, settings.sha)
        target = _target(p, path, read_text(path))
        if target.before is not None and not owns_workflow(target.before, p):
            return FilePlan(
                path,
                target.display,
                "conflict",
                target.before,
                text,
                "workflow owner is missing or different; remove or edit it manually",
                "manual",
                manual=True,
            )
        return _planned(target, text, update=False, force=settings.force)
    return _omitted_workflow(p, settings)


def _manifest_row(p: Project, settings: Settings) -> FilePlan:
    path = p.dir / "pyproject.toml"
    wanted = requirements(settings.model, replay=settings.replay)
    edit = add_requirements(p.manifest_text, p.manifest, wanted)
    target = _target(p, path, p.manifest_text)
    row = _planned(target, edit.text, update=True, force=settings.force)
    if edit.conflicts:
        return replace(row, action="conflict", detail="; ".join(edit.conflicts), manual=True)
    return row


def file_plan(p: Project, settings: Settings) -> list[FilePlan]:
    """The rows in the order of the spec: eval, workflow, `.gitignore`, `pyproject.toml`."""
    eval_path = p.dir / EVAL_FILE
    text = eval_template(settings.model, replay=settings.replay)
    eval_target = _target(p, eval_path, read_text(eval_path))
    files = [_planned(eval_target, text, update=False, force=settings.force)]
    workflow_row = _workflow_row(p, settings)
    if workflow_row is not None:
        files.append(workflow_row)
    ignore = p.dir / ".gitignore"
    before = read_text(ignore)
    ignore_target = _target(p, ignore, before)
    files.append(
        _planned(ignore_target, update_gitignore(before), update=True, force=settings.force)
    )
    files.append(_manifest_row(p, settings))
    return files


def _split(text: str) -> list[str]:
    return text.removesuffix("\n").split("\n")


def diff(file: FilePlan) -> str:
    """The whole file out and the whole file in, with no context lines (`spec/init.md`)."""
    removing = file.workflow_removal is not None
    old = [] if file.before is None else _split(file.before)
    new = [] if removing else _split(file.after)
    source = "/dev/null" if file.before is None else f"a/{file.display}"
    target = "/dev/null" if removing else f"b/{file.display}"
    head = f"--- {source}\n+++ {target}\n@@ -1,{len(old)} +{0 if removing else 1},{len(new)} @@\n"
    return head + "".join(f"-{line}\n" for line in old) + "".join(f"+{line}\n" for line in new)


@dataclass(frozen=True, slots=True)
class _Staged:
    temporary: Path
    destination: Path
    display: str


@dataclass(slots=True)
class _Progress:
    current: str = ""
    written: list[str] = field(default_factory=list)
    removed: list[str] = field(default_factory=list)


def _cleanup(staged: Sequence[_Staged], written: Sequence[str]) -> list[str]:
    """Deletes the temporary files that no rename used, and returns those that stay."""
    left: list[str] = []
    for item in staged:
        if item.display in written:
            continue
        try:
            item.temporary.unlink()
        except FileNotFoundError:
            continue
        except OSError:
            left.append(str(item.temporary))
    return left


def _stage_files(
    files: Sequence[FilePlan], staged: list[_Staged], removals: list[FilePlan], progress: _Progress
) -> None:
    for file in files:
        if file.action == "unchanged":
            continue
        progress.current = file.display
        if file.action == "conflict":
            raise RuntimeError(f"cannot write conflict {file.display}")
        if file.action == "remove":
            removals.append(file)
            continue
        file.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = file.path.parent / f".{file.path.name}.{uuid.uuid4().hex}.tmp"
        staged.append(_Staged(temporary, file.path, file.display))
        with temporary.open("xb") as handle:
            handle.write(file.after.encode("utf-8"))


def _validate_files(files: Sequence[FilePlan], progress: _Progress) -> None:
    for file in files:
        progress.current = file.display
        try:
            file.path.lstat()
        except FileNotFoundError:
            current = None
        else:
            current = file.path.read_bytes().decode("utf-8")
        if current != file.before:
            raise RuntimeError(f"{file.display} changed since planning; rerun trialkit init")


def _commit_files(
    staged: Sequence[_Staged], removals: Sequence[FilePlan], progress: _Progress
) -> None:
    for file in removals:
        progress.current = file.display
        file.path.unlink()
        progress.removed.append(file.display)
    for item in staged:
        progress.current = item.display
        os.replace(item.temporary, item.destination)
        progress.written.append(item.display)


def _report(progress: _Progress, left: Sequence[str]) -> str:
    writes = f"; already written: {', '.join(progress.written)}" if progress.written else ""
    deletes = f"; already removed: {', '.join(progress.removed)}" if progress.removed else ""
    cleanup = f"; could not remove temporary files: {', '.join(left)}" if left else ""
    status = f"{writes}{deletes}" or "; nothing written"
    return f"{status}{cleanup}"


def write_plan(files: Sequence[FilePlan]) -> None:
    """Writes every file or none that is not already in place.

    Each new text goes to a temporary file first. Then init removes a workflow that it may remove,
    and renames the temporary files over their targets. When a step fails, the error names what
    already changed. A keyboard interrupt passes on as it is, with that report as a note.
    """
    staged: list[_Staged] = []
    removals: list[FilePlan] = []
    progress = _Progress()
    try:
        _stage_files(files, staged, removals, progress)
        _validate_files(files, progress)
        _commit_files(staged, removals, progress)
    except BaseException as cause:
        left = _cleanup(staged, progress.written)
        message = f"init write failed for {progress.current}{_report(progress, left)}"
        if isinstance(cause, Exception):
            raise OSError(f"{message}: {cause}") from cause
        cause.add_note(message)
        raise
