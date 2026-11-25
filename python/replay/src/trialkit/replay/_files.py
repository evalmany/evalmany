"""Versioned cassette files, validated before an atomic replacement."""

from __future__ import annotations

import os
import uuid
from pathlib import Path
from typing import cast

from trialkit.core.util import describe_value

from ._cassette import index_cassette
from ._json import loads, pretty
from ._types import Cassette


def _path(path: str | os.PathLike[str], who: str) -> Path:
    if not isinstance(path, str | os.PathLike) or os.fspath(path) == "":
        raise TypeError(f"{who}: path must be a non-empty path, got {describe_value(path)}")
    return Path(path)


def read_cassette(path: str | os.PathLike[str]) -> Cassette:
    """Read a version-1 JSON cassette, allowing one leading UTF-8 byte order mark."""
    target = _path(path, "read_cassette")
    text = target.read_bytes().decode("utf-8", "replace").removeprefix("\ufeff")
    try:
        value = loads(text)
    except ValueError as error:
        raise ValueError(f"read_cassette: {target} is not valid JSON: {error}") from error
    version = value.get("version") if isinstance(value, dict) else None
    if isinstance(version, bool) or version != 1:
        raise TypeError(
            f"read_cassette: {target}: unsupported cassette version {describe_value(version)}"
        )
    entries = value.get("entries")
    index_cassette(entries, f"read_cassette: {target}")
    return cast(Cassette, entries)


def write_cassette(path: str | os.PathLike[str], cassette: Cassette) -> None:
    """Validate and atomically replace a two-space JSON file with LF and a final newline."""
    target = _path(path, "write_cassette")
    index_cassette(cassette, "write_cassette")
    content = pretty({"version": 1, "entries": cassette}).encode("utf-8")
    target.parent.mkdir(parents=True, exist_ok=True)
    temporary = target.with_name(f"{target.name}.{uuid.uuid4()}.tmp")
    # Only clean up a file that this call created, never one that collided with its name.
    handle = temporary.open("xb")
    try:
        with handle:
            handle.write(content)
        os.replace(temporary, target)
    except BaseException as error:
        try:
            temporary.unlink(missing_ok=True)
        except OSError as cleanup:
            message = f"write_cassette: cannot remove temporary cassette {temporary}: {cleanup}"
            if not isinstance(error, Exception):
                error.add_note(message)
                raise error from None
            raise OSError(message) from error
        raise
