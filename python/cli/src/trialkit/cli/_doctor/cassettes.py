"""The cassette folder: every `*.json` file under it reads as a cassette."""

from __future__ import annotations

import os
import stat
from pathlib import Path

from trialkit.cli._args import UsageError
from trialkit.cli._doctor.check import Check, listed, passed, problem
from trialkit.cli._format import plural


def _is_regular(path: str) -> bool:
    """Whether the path is a regular file, after following links. A pipe or a device is not."""
    try:
        return stat.S_ISREG(os.stat(path).st_mode)
    except OSError:
        return False


def _json_files(folder: Path) -> tuple[list[str], list[str], list[str]]:
    """The `*.json` files under a folder, at any depth: the regular files (after following links),
    the other entries (a pipe, a device, a link to a folder), which are never opened, and the
    folders that cannot be read."""
    files: list[str] = []
    skipped: list[str] = []
    unreadable: list[str] = []
    pending = [str(folder)]
    while pending:
        directory = pending.pop()
        try:
            with os.scandir(directory) as entries:
                found = list(entries)
        except OSError as error:
            unreadable.append(f"{directory}: cannot read the folder ({error.strerror})")
            continue
        for entry in found:
            if entry.is_dir(follow_symlinks=False):
                pending.append(entry.path)
            elif entry.name.endswith(".json"):
                (files if _is_regular(entry.path) else skipped).append(entry.path)
    return sorted(files), sorted(skipped), sorted(unreadable)


def check_cassettes(folder: Path) -> Check:
    """Reads each `*.json` file, at any depth, with the cassette reader of `trialkit-replay`."""
    try:
        # An optional distribution: the other commands must not need it.
        from trialkit.replay import read_cassette
    except ImportError as error:
        raise UsageError(
            "doctor --cassettes needs trialkit-replay; install it with pip install trialkit-replay"
        ) from error
    files, skipped, failures = _json_files(folder)
    for file in files:
        try:
            read_cassette(file)
        except (OSError, ValueError, TypeError) as error:
            failures.append(str(error).splitlines()[0] if str(error) else str(file))
    if failures:
        return problem(
            "fail",
            "cassettes",
            listed(failures),
            "record the cassettes above again, or delete them; make each folder readable",
        )
    if skipped:
        return problem(
            "warn",
            "cassettes",
            f"{plural(len(files), 'cassette')} read; "
            f"skipped, not a regular file: {listed(skipped)}",
            "delete the entries above, or replace them with cassette files",
        )
    if not files:
        return problem(
            "warn",
            "cassettes",
            f"no .json file under {folder}",
            "check the --cassettes folder, or record a cassette",
        )
    return passed("cassettes", f"{plural(len(files), 'cassette')} read")
