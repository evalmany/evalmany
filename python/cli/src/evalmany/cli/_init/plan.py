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

from evalmany.cli._init.detect import Project, read_text, workflow_path
from evalmany.cli._init.eval_template import eval_template
from evalmany.cli._init.gitignore import update_gitignore
from evalmany.cli._init.options import Ci, Model, PackageManager
from evalmany.cli._init.toml_edit import add_requirements
from evalmany.cli._init.workflow import owns_workflow, workflow, workflow_status
from evalmany.cli._version import VERSION

EVAL_FILE = Path("evals") / "test_example_eval.py"

Action = Literal["create", "update", "unchanged", "kept", "conflict", "remove"]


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
    1.2.3. The distributions of evalmany share their version."""
    match = re.fullmatch(r"(\d+)\.(\d+)\.\d+(?:a\d+)?", version)
    if match is None:
        raise ValueError(f"the CLI version {version!r} is not a release")
    major, minor = int(match.group(1)), int(match.group(2))
    upper = f"0.{minor + 1}" if major == 0 else str(major + 1)
    return f">={match.group(0)},<{upper}"


def requirements(model: Model, *, replay: bool) -> list[str]:
    """What the example eval needs besides pytest, which `pytest-evalmany` brings."""
    span = release_range(VERSION)
    result = [f"pytest-evalmany{span}", f"evalmany{span}"]
    if model != "fake":
        result.append(f"evalmany-judge{span}")
        if replay:
            result.append(f"evalmany-replay{span}")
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


def _example_eval(p: Project, text: str) -> FilePlan:
    """The example eval. An existing one is the user's: init never replaces it, also with
    `--force`."""
    path = p.dir / EVAL_FILE
    row = _planned(_target(p, path, read_text(path)), text, update=False, force=False)
    if row.action != "conflict":
        return row
    detail = "your file; delete it and run init again for a new example"
    return replace(row, action="kept", after=row.before or "", detail=detail)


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
        text = workflow(p, path, settings.sha)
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
    files = [_example_eval(p, eval_template(settings.model, replay=settings.replay))]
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
    """One hunk with up to three context lines on each side (`spec/init.md`)."""
    removing = file.workflow_removal is not None
    old = [] if file.before is None else _split(file.before)
    new = [] if removing else _split(file.after)
    source = "/dev/null" if file.before is None else f"a/{file.display}"
    target = "/dev/null" if removing else f"b/{file.display}"
    limit = min(len(old), len(new))
    prefix = 0
    while prefix < limit and old[prefix] == new[prefix]:
        prefix += 1
    if prefix == len(old) == len(new):
        return ""

    suffix = 0
    while suffix < limit - prefix and old[-suffix - 1] == new[-suffix - 1]:
        suffix += 1
    start = max(0, prefix - 3)
    old_end = len(old) - suffix
    new_end = len(new) - suffix
    trailing = min(3, suffix)

    def hunk_range(count: int) -> str:
        return f"{start + (count > 0)},{count}"

    old_range = hunk_range(old_end - start + trailing)
    new_range = hunk_range(new_end - start + trailing)

    lines = [
        f"--- {source}\n+++ {target}\n",
        f"@@ -{old_range} +{new_range} @@\n",
    ]
    lines.extend(f" {old[i]}\n" for i in range(start, prefix))
    lines.extend(f"-{old[i]}\n" for i in range(prefix, old_end))
    lines.extend(f"+{new[i]}\n" for i in range(prefix, new_end))
    lines.extend(f" {old[i]}\n" for i in range(old_end, old_end + trailing))
    return "".join(lines)


@dataclass(slots=True)
class _Staged:
    temporary: Path
    plan: FilePlan
    consumed: bool = False


@dataclass(slots=True)
class _Progress:
    current: str = ""
    written: list[str] = field(default_factory=list)
    removed: list[str] = field(default_factory=list)


def _cleanup(staged: Sequence[_Staged]) -> list[tuple[_Staged, OSError]]:
    """Deletes owned drafts that a rename did not consume; returns the failures."""
    left: list[tuple[_Staged, OSError]] = []
    for item in staged:
        if item.consumed:
            continue
        try:
            item.temporary.unlink()
        except FileNotFoundError:
            pass
        except OSError as cause:
            left.append((item, cause))
            continue
        item.consumed = True
    return left


def _stage_files(
    files: Sequence[FilePlan], staged: list[_Staged], removals: list[FilePlan], progress: _Progress
) -> None:
    for file in files:
        if file.action in ("unchanged", "kept"):
            continue
        progress.current = file.display
        if file.action == "conflict":
            raise RuntimeError(f"cannot write conflict {file.display}")
        if file.action == "remove":
            removals.append(file)
            continue
        file.path.parent.mkdir(parents=True, exist_ok=True)
        temporary = file.path.parent / f".{file.path.name}.{uuid.uuid4().hex}.tmp"
        with temporary.open("xb") as handle:
            staged.append(_Staged(temporary, file))
            handle.write(file.after.encode("utf-8"))


def _changed(file: FilePlan) -> RuntimeError:
    return RuntimeError(f"{file.display} changed since planning; rerun evalmany init")


def _validate_file(file: FilePlan) -> None:
    if file.before is None:
        try:
            file.path.lstat()
        except FileNotFoundError:
            return
    elif read_text(file.path) == file.before:
        return
    raise _changed(file)


def _commit_files(
    staged: Sequence[_Staged], removals: Sequence[FilePlan], progress: _Progress
) -> None:
    for file in removals:
        progress.current = file.display
        _validate_file(file)
        file.path.unlink()
        progress.removed.append(file.display)
    for item in staged:
        file = item.plan
        progress.current = file.display
        if file.before is None:
            try:
                os.link(item.temporary, file.path)
            except FileExistsError as cause:
                raise _changed(file) from cause
        else:
            _validate_file(file)
            os.replace(item.temporary, file.path)
            item.consumed = True
        progress.written.append(file.display)


def _report(progress: _Progress, left: Sequence[str]) -> str:
    writes = f"; already written: {', '.join(progress.written)}" if progress.written else ""
    deletes = f"; already removed: {', '.join(progress.removed)}" if progress.removed else ""
    cleanup = f"; could not remove temporary files: {', '.join(left)}" if left else ""
    status = f"{writes}{deletes}" or "; nothing written"
    return f"{status}{cleanup}"


def write_plan(files: Sequence[FilePlan]) -> None:
    """Stages and checks every destination before removing, linking or replacing files.

    Each create must find no existing entry. Updates and removals recheck their original bytes.
    Earlier writes are not rolled back. A failure names them and any drafts left behind.
    """
    staged: list[_Staged] = []
    removals: list[FilePlan] = []
    progress = _Progress()
    failure: BaseException | None = None
    try:
        _stage_files(files, staged, removals, progress)
        for file in files:
            progress.current = file.display
            _validate_file(file)
        _commit_files(staged, removals, progress)
    except BaseException as cause:
        failure = cause
    try:
        left = _cleanup(staged)
    except BaseException as interrupt:
        paths = [str(item.temporary) for item in staged if not item.consumed]
        interrupt.add_note(f"init draft cleanup interrupted{_report(progress, paths)}")
        if failure is not None:
            raise interrupt from failure
        raise
    if failure is None:
        if not left:
            return
        draft, failure = left[0]
        progress.current = draft.plan.display
    paths = [str(item.temporary) for item, _ in left]
    message = f"init write failed for {progress.current}{_report(progress, paths)}"
    if isinstance(failure, Exception):
        raise OSError(f"{message}: {failure}") from failure
    failure.add_note(message)
    raise failure
