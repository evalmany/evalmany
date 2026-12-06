"""The command line of `trialkit doctor`: its options and its usage text (`spec/cli.md`)."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from trialkit.cli._args import UsageError
from trialkit.cli._init.options import tokenize

DOCTOR_USAGE = """trialkit doctor [options]

  Checks the setup of a project and says what to fix: runtime and package versions, the pytest
  plugin, eval-results, cassettes and the generated workflow. Each check prints ok, warn or fail.
  Nothing is written and no network is used.

  --dir <path>         Project folder (default: current folder).
  --cassettes <dir>    Also read every *.json file under this folder as a cassette.
  --format <format>    text (default) or json.

Exit codes: 0 no check failed (warnings are allowed); 1 a check failed; 2 invalid arguments.
"""

_VALUES = frozenset({"dir", "cassettes", "format"})


@dataclass(frozen=True, slots=True)
class DoctorArgs:
    dir: str = "."
    # The folder whose `*.json` files must be cassettes.
    cassettes: str | None = None
    format: Literal["text", "json"] = "text"
    help: bool = False


def parse_doctor(argv: Sequence[str]) -> DoctorArgs:
    """Reads the arguments that follow `doctor`. Raises `UsageError` for an invalid command line."""
    values, flags, positionals = tokenize(argv, _VALUES, frozenset({"help"}))
    if "help" in flags:
        return DoctorArgs(help=True)
    if positionals:
        raise UsageError("doctor takes no positional arguments")
    for name in ("dir", "cassettes"):
        if values.get(name) == "":
            raise UsageError(f"--{name} must not be empty")
    output = values.get("format", "text")
    if output not in ("text", "json"):
        raise UsageError(f'--format must be text or json, got "{output}"')
    return DoctorArgs(
        values.get("dir", "."), values.get("cassettes"), "json" if output == "json" else "text"
    )
