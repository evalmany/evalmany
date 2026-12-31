"""`evalmany doctor` for Python projects. The contract, shared with the TypeScript command line, is
the Doctor section of `spec/cli.md`."""

from __future__ import annotations

import os
import sys
from collections.abc import Sequence
from pathlib import Path

from evalmany.cli._args import UsageError
from evalmany.cli._doctor.cassettes import check_cassettes
from evalmany.cli._doctor.check import Check, checks_json, problem, render_checks, worst
from evalmany.cli._doctor.environment import (
    check_adapter,
    check_environment,
    check_packages,
    check_runtime,
    installed_distributions,
)
from evalmany.cli._doctor.options import DOCTOR_USAGE, DoctorArgs, parse_doctor
from evalmany.cli._doctor.results import check_gitignore, check_results
from evalmany.cli._doctor.workflow import check_workflow
from evalmany.cli._init.detect import project
from evalmany.cli._init.project_checks import (
    REQUIREMENTS_CI,
    requirements_import_command,
    setuptools_evals_fix,
)
from evalmany.cli._output import _write

__all__ = ["run_doctor"]


def _require_folder(option: str, path: str) -> Path:
    folder = Path(os.path.abspath(path))
    if not folder.is_dir():
        raise UsageError(f'{option} must be a folder, got "{path}"')
    return folder


def _doctor(args: DoctorArgs) -> int:
    """Runs the checks in the order of `spec/cli.md`. Returns 1 when one fails."""
    _require_folder("--dir", args.dir)
    cassettes = None if args.cassettes is None else _require_folder("--cassettes", args.cassettes)
    p = project(args.dir)
    distributions = installed_distributions()
    outside = check_environment(
        p,
        args.dir,
        distributions,
        under_uv=bool(os.environ.get("UV")),
        configured=os.environ.get("UV_PROJECT_ENVIRONMENT", ""),
    )
    found: list[Check | None] = [
        check_runtime(),
        *((outside,) if outside else (check_packages(distributions), check_adapter(distributions))),
        check_results(p),
        check_gitignore(p),
        None if cassettes is None else check_cassettes(cassettes),
        (workflow := check_workflow(p, args.dir)),
    ]
    checks = [check for check in found if check is not None]
    if (p.dir / "evals").is_dir() and (packaging_fix := setuptools_evals_fix(p)) is not None:
        checks.append(
            problem(
                "warn" if packaging_fix.pip_only else "fail",
                "packaging",
                packaging_fix.message,
                f"add {packaging_fix.setting} under {packaging_fix.header} in pyproject.toml",
            )
        )
    if workflow is not None and (import_command := requirements_import_command(p)):
        checks.append(problem("warn", "requirements", REQUIREMENTS_CI, f"run {import_command}"))
    _write(sys.stdout, checks_json(checks) if args.format == "json" else render_checks(checks))
    return 1 if worst(checks) == "fail" else 0


def run_doctor(argv: Sequence[str]) -> int:
    """Runs `evalmany doctor` with the arguments that follow `doctor`, and returns the exit code.

    An invalid command line raises `UsageError`, which `main` turns into exit code 2."""
    args = parse_doctor(argv)
    if args.help:
        _write(sys.stdout, DOCTOR_USAGE)
        return 0
    return _doctor(args)
