"""Find JSON Lines files for the history and trace readers."""

from __future__ import annotations

import os
import stat
import sys
from collections.abc import Callable, Sequence
from typing import NoReturn

from trialkit.core._jsontext import utf16_order


def discover_jsonl_files(
    paths: Sequence[str | os.PathLike[str]],
    *,
    on_empty_directory: Callable[[str], None] | None = None,
) -> list[str]:
    """Discover explicit files and folder candidates before deduplicating by real path."""
    found: list[str] = []
    for path in paths:
        text = os.fspath(path)
        # Unlike os.walk, os.stat raises for an explicitly named missing path.
        if stat.S_ISREG(os.stat(text).st_mode):
            found.append(text)
            continue
        before = len(found)
        for directory, children, names in os.walk(text, onerror=_raise):
            if sys.platform == "win32":
                # followlinks=False skips symlinks but not NTFS directory junctions.
                children[:] = [
                    name
                    for name in children
                    if os.lstat(os.path.join(directory, name)).st_reparse_tag
                    != stat.IO_REPARSE_TAG_MOUNT_POINT
                ]
            for name in names:
                if not name.endswith(".jsonl"):
                    continue
                file = os.path.join(directory, name)
                try:
                    if not stat.S_ISREG(os.stat(file).st_mode):
                        continue
                except OSError:
                    # Keep an uninspectable target: the reader reports the file problem.
                    pass
                found.append(file)
        if len(found) == before and on_empty_directory is not None:
            on_empty_directory(text)
    files: dict[str, str] = {}
    for file in sorted(found, key=utf16_order):
        files.setdefault(os.path.realpath(file), file)
    return list(files.values())


def _raise(error: OSError) -> NoReturn:
    raise error
