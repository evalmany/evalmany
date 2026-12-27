"""Versioned cassette files, validated before an atomic replacement."""

from __future__ import annotations

import os
import uuid
from collections.abc import Callable, Sequence
from pathlib import Path
from threading import Lock
from typing import cast

from evalmany.core.util import describe_value

from ._cassette import body_paths, index_cassette, names
from ._errors import misuse_error
from ._json import check_file_json, dumps, loads, normalize_numbers
from ._state import State, check_hint
from ._types import Cassette

_RECORDING_ADVICE = 'Use "auto" to add missing replies or "record" to refresh them.'


def _path(path: str | os.PathLike[str], who: str, *, file_only: bool = False) -> Path:
    try:
        filesystem = os.fspath(path)
        if not isinstance(filesystem, str) or not filesystem:
            raise TypeError("filesystem form must be a non-empty string")
    except TypeError as cause:
        raise misuse_error(
            f"{who}: path must have a non-empty string filesystem form, "
            f"got {describe_value(path)}; use a non-empty string or text path object"
        ) from cause
    target = Path(filesystem)
    if file_only and (os.path.basename(filesystem) in ("", ".", "..") or target.is_dir()):
        raise misuse_error(
            f"{who}: path must name a file, got {describe_value(path)}. Pass a cassette file path."
        )
    return target


def read_cassette(path: str | os.PathLike[str]) -> Cassette:
    """Read a version-1 JSON cassette, allowing one leading UTF-8 byte order mark."""
    target = _path(path, "read_cassette")
    content = target.read_bytes()
    try:
        text = content.decode("utf-8").removeprefix("\ufeff")
        value = loads(text)
    except ValueError as error:
        raise ValueError(f"read_cassette: {target} is not valid JSON: {error}") from error
    version = value.get("version") if isinstance(value, dict) else None
    if isinstance(version, bool) or version != 1:
        raise misuse_error(
            f"read_cassette: {target}: unsupported cassette version {describe_value(version)}; "
            "use a version-1 cassette or record it again"
        )
    entries = value.get("entries")
    index_cassette(entries, f"read_cassette: {target}", lambda position, _: position)
    return cast(Cassette, normalize_numbers(entries))


def _absolute_cassette(path: Path) -> Path:
    parent = path.parent
    parts = [path.name]
    while True:
        try:
            return parent.resolve(strict=True).joinpath(*reversed(parts))
        except FileNotFoundError:
            ancestor = parent.parent
            if ancestor == parent:
                raise
            parts.append(parent.name)
            parent = ancestor


def open_state(  # noqa: PLR0913 - shared file and matching options of all the setup helpers
    path: str | os.PathLike[str],
    mode: str,
    who: str,
    *,
    match_headers: Sequence[str],
    redact_query: Sequence[str],
    redact_body: Sequence[str],
    hint: str | None,
) -> tuple[Path, State] | None:
    """Validate setup inputs and create a recorder or replay state, except in live mode."""
    if mode not in ("replay", "auto", "record", "live"):
        raise misuse_error(
            f'{who}: mode must be "replay", "auto", "record", or "live", got {describe_value(mode)}'
        )
    check_hint(hint, who)
    if mode == "live":
        names(match_headers, "match_headers", who)
        names(redact_query, "redact_query", who)
        body_paths(redact_body, who)
        return None
    target = _absolute_cassette(_path(path, who, file_only=True))
    try:
        cassette = read_cassette(target)
    except FileNotFoundError as cause:
        if mode == "replay":
            message = f"{who}: {target} does not exist. {_RECORDING_ADVICE}"
            raise misuse_error(message if hint is None else f"{message} {hint}") from cause
        cassette = []
    return target, State(
        cassette,
        who=who,
        recording=mode != "replay",
        mode="record" if mode == "record" else "auto",
        match_headers=match_headers,
        redact_query=redact_query,
        redact_body=redact_body,
        hint=hint,
        recording_advice=_RECORDING_ADVICE,
    )


def write_cassette(path: str | os.PathLike[str], cassette: Cassette) -> None:
    """Validate and atomically replace a two-space JSON file with LF and a final newline."""
    target = _path(path, "write_cassette")
    check_file_json(cassette, "write_cassette")
    index_cassette(cassette, "write_cassette", lambda position, _: position)
    content = (dumps({"version": 1, "entries": cassette}, pretty=True) + "\n").encode("utf-8")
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


def cassette_saver(path: str | os.PathLike[str]) -> Callable[[Cassette], None]:
    """Return one serialized file-save callback; share it for this destination."""
    target = _path(path, "cassette_saver")
    lock = Lock()

    def save(cassette: Cassette) -> None:
        with lock:
            # Validation, snapshot serialization, and replacement all stay under this save lock.
            write_cassette(target, cassette)

    return save
