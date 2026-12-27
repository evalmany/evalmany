"""`evalmany init` for pytest projects. The contract, shared with the TypeScript command line, is
`spec/init.md`."""

from __future__ import annotations

import sys
from collections.abc import Sequence

from evalmany.cli._init.command import init
from evalmany.cli._init.options import INIT_USAGE, parse_init
from evalmany.cli._init.process import process_io
from evalmany.cli._output import _write

__all__ = ["run_init"]


def run_init(argv: Sequence[str]) -> int:
    """Runs `evalmany init` with the arguments that follow `init`, and returns the exit code.

    An invalid command line raises `UsageError`, which `main` turns into exit code 2, and so does a
    choice that init cannot make without a question. A conflict returns 1 after it says why.
    """
    args = parse_init(argv)
    if args.help:
        _write(sys.stdout, INIT_USAGE)
        return 0
    try:
        return init(args, process_io())
    except KeyboardInterrupt as error:
        notes = "".join(f"evalmany: {note}\n" for note in getattr(error, "__notes__", ()))
        _write(sys.stderr, f"\nevalmany: interrupted\n{notes}")
        return 130
