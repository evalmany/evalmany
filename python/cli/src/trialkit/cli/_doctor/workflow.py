"""The generated workflow: it is what `init --dry-run --yes` would write now."""

from __future__ import annotations

from trialkit.cli._args import UsageError
from trialkit.cli._doctor.check import Check, passed, problem
from trialkit.cli._init.command import Io, plan_init
from trialkit.cli._init.detect import Project, read_text, workflow_path
from trialkit.cli._init.options import InitArgs
from trialkit.cli._init.workflow import owns_workflow, workflow_status

_QUIET = Io(stdout=lambda _: None, stderr=lambda _: None, install=lambda *_: None)


def check_workflow(p: Project, dir_option: str) -> Check | None:
    """The workflow check, or `None` when init did not write a workflow for this project: only its
    marker and project line say so. Any other file at that path is the user's."""
    path = workflow_path(p)
    where = "" if dir_option == "." else f' --dir "{dir_option}"'
    try:
        text = read_text(path)
        if text is None or workflow_status(text) == "unrecognized" or not owns_workflow(text, p):
            return None
        plan = plan_init(p, InitArgs(dry_run=True, yes=True), _QUIET)
    except (UsageError, ValueError) as error:
        return problem(
            "warn",
            "workflow",
            f"cannot compare the workflow with init: {error}",
            f"run trialkit init --dry-run{where} to see why",
        )
    row = next((file for file in plan.files if file.path == path), None)
    if row is not None and row.action == "unchanged":
        return passed("workflow", f"{row.display} is up to date")
    display = row.display if row is not None else str(path)
    return problem(
        "warn",
        "workflow",
        f"{display} differs from what trialkit init writes now",
        f"trialkit init --dry-run{where} shows the change; trialkit init --force{where} applies "
        "it and also replaces other changed init files",
    )
