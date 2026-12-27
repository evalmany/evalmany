"""One line of the doctor report, and how a list of lines prints. The contract is `spec/cli.md`."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from evalmany.cli._json import to_json

Status = Literal["ok", "warn", "fail"]


@dataclass(frozen=True, slots=True)
class Check:
    """A check. Every status but `ok` has a one-line fix."""

    name: str
    status: Status
    message: str
    fix: str | None = None


def passed(name: str, message: str) -> Check:
    return Check(name, "ok", message)


def problem(status: Literal["warn", "fail"], name: str, message: str, fix: str) -> Check:
    return Check(name, status, message, fix)


def listed(items: Sequence[str], limit: int = 3) -> str:
    """The first few items in one line, and how many more there are."""
    rest = len(items) - limit
    return "; ".join(items[:limit]) + (f"; and {rest} more" if rest > 0 else "")


def worst(checks: Sequence[Check]) -> Status:
    """The worst status: `fail`, then `warn`, then `ok`."""
    if any(check.status == "fail" for check in checks):
        return "fail"
    return "warn" if any(check.status == "warn" for check in checks) else "ok"


def render_checks(checks: Sequence[Check]) -> str:
    """One line per check, and the fix of each problem on the line below it."""
    width = max(len(check.name) for check in checks)
    lines = []
    for check in checks:
        lines.append(f"{check.status:<4}  {check.name:<{width}}  {check.message}\n")
        if check.fix is not None:
            lines.append(f"{'':<{6 + width + 2}}fix: {check.fix}\n")
    return "".join(lines)


def checks_json(checks: Sequence[Check]) -> str:
    rows = [
        {
            "name": c.name,
            "status": c.status,
            "message": c.message,
            **({"fix": c.fix} if c.fix else {}),
        }
        for c in checks
    ]
    return to_json({"status": worst(checks), "checks": rows})
