"""UTF-8 output for every CLI command, independent of the stream's encoding."""

from __future__ import annotations

import errno
import os
import stat
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import TextIO

from trialkit.cli._args import UsageError
from trialkit.core.internal import is_well_formed


def _utf8_text(text: str) -> str:
    """Replace lone surrogates as Node's UTF-8 output does, retaining valid pairs."""
    if not is_well_formed(text):
        return text.encode("utf-16", "surrogatepass").decode("utf-16", "replace")
    return text


def _write(stream: TextIO, text: str) -> None:
    text = _utf8_text(text)
    if hasattr(stream, "buffer"):
        stream.flush()
        stream.buffer.write(text.encode("utf-8"))
        stream.buffer.flush()
    else:
        stream.write(text)


def _identity(path: Path, *, follow_symlinks: bool = True) -> os.stat_result | None:
    try:
        return path.stat(follow_symlinks=follow_symlinks)
    except FileNotFoundError:
        return None


def _is_junction(entry: os.stat_result) -> bool:
    """A Windows directory junction; mypy checks this branch only for Windows."""
    if sys.platform == "win32":
        return entry.st_reparse_tag == stat.IO_REPARSE_TAG_MOUNT_POINT
    return False


def _reject_verbatim(path: Path, kind: str) -> None:
    if os.name == "nt" and str(path).startswith("\\\\?\\"):
        raise UsageError(
            f"--out cannot use a Windows verbatim {kind} path {str(path)!r}; "
            "use an ordinary path or write to stdout"
        )


def _full_path(path: Path) -> Path:
    # abspath calls GetFullPathName on Windows. POSIX must follow links before '..'.
    return Path(os.path.abspath(path)) if os.name == "nt" else path


def _resolved_parent(directory: Path) -> str:
    try:
        parent = str(directory.resolve(strict=True))
    except FileNotFoundError:
        return str(directory)  # An absent volume has no physical path.
    if os.name != "nt":
        return parent
    # Windows link targets can supply an extended prefix that Path.resolve preserves.
    unc = "\\\\?\\UNC\\"
    if parent.startswith(unc):
        return "\\\\" + parent.removeprefix(unc)
    dos = parent.removeprefix("\\\\?\\")
    return dos if dos[1:3] == ":\\" else parent


def _projected_path(path: Path) -> tuple[Path, list[str]]:
    """Walk link targets from their physical parent, even when the final target is missing."""
    missing: list[str] = []
    names = list(reversed(path.parts))
    current = Path(names.pop()) if path.anchor else Path.cwd()
    links = 0
    while names:
        name = names.pop()
        if name == "..":
            if missing:
                missing.pop()
            else:
                current = current.parent
            continue
        candidate = current / name
        entry = None if missing else _identity(candidate, follow_symlinks=False)
        if entry is None:
            parent = missing[-1] if missing else _resolved_parent(current)
            missing.append(os.path.join(parent, name))
        elif stat.S_ISLNK(entry.st_mode) or _is_junction(entry):
            links += 1
            if links > 40:
                raise OSError(errno.ELOOP, "too many symbolic links", str(path))
            target = candidate.readlink()
            if target.anchor:
                current = Path(target.anchor)
            names.extend(reversed(target.parts[1:] if target.anchor else target.parts))
        else:
            current = candidate
    # A missing link target uses the same Win32 normalization as a planned write.
    if os.name == "nt" and links and missing:
        missing[-1] = str(_full_path(Path(missing[-1])))
    return current, missing


def _planned_output(output: Path) -> tuple[set[str], os.stat_result | None]:
    paths: set[str] = set()
    target, missing = _projected_path(_full_path(output))
    # Normalize each recursive mkdir destination as its own path, not as an interior component.
    directory = output.parent
    while _identity(directory) is None:
        _, parents = _projected_path(_full_path(directory))
        if parents:
            paths.add(parents[-1])
        ancestor = directory.parent
        if ancestor == directory:
            break
        directory = ancestor
    if not missing:
        return paths, _identity(target)
    paths.add(missing[-1])
    return paths, None


def _aliases_input(output: Path, inputs: Sequence[str]) -> str | None:
    if not inputs:
        return None
    destination = _identity(output)
    paths: set[str] | None = None
    projected_identity = destination
    for path in inputs:
        input_path = Path(path)
        source = _identity(input_path)
        if source is not None and stat.S_ISDIR(source.st_mode):
            continue
        if source is None:
            _reject_verbatim(input_path, "missing input")
        if destination is None and paths is None:
            paths, projected_identity = _planned_output(output)
        if source is None:
            referent, missing = _projected_path(_full_path(input_path))
            if missing:
                if paths is not None and missing[-1] in paths:
                    return path
                continue
            source = _identity(referent)
        if (
            source is not None
            and projected_identity is not None
            and os.path.samestat(source, projected_identity)
        ):
            return path
    return None


def write_output(path: str, text: str, inputs: Sequence[str] = ()) -> None:
    if path == "-":
        _write(sys.stdout, text)
        return
    output = Path(path)
    _reject_verbatim(output, "output")
    try:
        source = _aliases_input(output, inputs)
    except OSError as cause:
        raise OSError(
            f"--out {path!r}: could not verify that the output is separate from the inputs "
            f"({cause}); fix the path or use --out -"
        ) from cause
    if source is not None:
        raise UsageError(
            f"--out {path!r} conflicts with input {source!r}; choose a separate output path"
        )
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(_utf8_text(text), encoding="utf-8", newline="\n")
    _write(sys.stderr, f"trialkit: wrote {path}\n")
