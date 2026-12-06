"""Reporters: a JSON Lines file for each run, and a summary on the console.

`run_file_opener` is the part that every file reporter shares (`jsonl_file` here, `junit_file` in
`_junit`), as `runFileOpener` is in TypeScript.
"""

from __future__ import annotations

import contextlib
import os
import sys
import unicodedata
from collections.abc import Callable
from typing import IO

from trialkit.core._events import (
    CaseCompleted,
    CheckCompleted,
    Event,
    Reporter,
    RunCompleted,
    RunStarted,
)
from trialkit.core._jsontext import describe_value, json_text
from trialkit.core._logs import LOG_ATTACHMENT, format_logs, is_log_entry
from trialkit.core._results import Attachment

_MAX_SLUG_BYTES = 200
_MAX_SLUG_CHARS = 100


def run_file_opener(
    reporter: str,
    directory: str | os.PathLike[str] | None,
    path: str | os.PathLike[str] | None,
    extension: str,
) -> Callable[[RunStarted], IO[str]]:
    """For a file reporter: checks the options once, and returns the function that opens a run file.

    Exactly one of `directory` and `path` must be a non-empty string or path. Otherwise this raises
    a `TypeError` that starts with `reporter`, so that a wrong option fails when the reporter is
    created, not at its first run. The returned function creates the directory and opens the file
    of the run for exclusive creation: `<directory>/<slug>.<run id>.<extension>`, or `path`. A file
    that exists is a `FileExistsError` that tells you to delete it or to use `dir`.
    """
    path_of = run_file_path(reporter, directory, path, extension)

    def open_file(event: RunStarted) -> IO[str]:
        target = path_of(event)
        parent = os.path.dirname(target)
        if parent:
            os.makedirs(parent, exist_ok=True)
        try:
            # Exclusive creation: two writers would mix their lines. `newline` keeps the line
            # ends the same on Windows.
            return open(target, "x", encoding="utf-8", newline="\n")
        except FileExistsError as error:
            raise FileExistsError(
                f"{reporter}: {target} already exists; delete it, or use dir for one file per run"
            ) from error

    return open_file


def run_file_path(
    reporter: str,
    directory: str | os.PathLike[str] | None,
    path: str | os.PathLike[str] | None,
    extension: str,
) -> Callable[[RunStarted], str]:
    """Validate file options and return a run's path without creating a directory or file."""
    if (directory is None) == (path is None):
        raise TypeError(f"{reporter} needs exactly one of dir or path")
    name, value = ("dir", directory) if directory is not None else ("path", path)
    text = os.fspath(value) if isinstance(value, str | os.PathLike) else None
    if not isinstance(text, str) or text == "":
        raise TypeError(f"{reporter}: {name} must be a non-empty string")

    def path_of(event: RunStarted) -> str:
        if name == "dir":
            file_name = f"{_slug(event['evalName'])}.{event['runId']}.{extension}"
            return os.path.join(text, file_name)
        return text

    return path_of


class _JsonlFile:
    def __init__(self, open_file: Callable[[RunStarted], IO[str]]) -> None:
        self._open = open_file
        # The open file of each run that has not ended yet, by run id.
        self._files: dict[str, IO[str]] = {}
        self._abandoned: set[str] = set()

    def on_event(self, event: Event) -> None:
        run_id = event["runId"]
        if run_id in self._abandoned:
            return
        if event["type"] == "RunStarted":
            self._files[run_id] = self._open(event)
        file = self._files.get(run_id)
        if file is None:
            return
        try:
            line = json_text(event) + "\n"
            if run_id in self._abandoned:
                return
            file.write(line)
            if run_id not in self._abandoned:
                file.flush()
        except Exception:
            self._close_after_error(run_id)
            raise
        if event["type"] == "RunCompleted":
            self._close_run(run_id)

    def _close_run(self, run_id: str) -> None:
        if (file := self._files.pop(run_id, None)) is not None:
            file.close()

    def _abandon(self, run_id: str) -> Callable[[], None]:
        """Prevent new I/O and return the cleanup for the file's worker."""
        self._abandoned.add(run_id)

        def cleanup() -> None:
            self._close_after_error(run_id)
            self._abandoned.discard(run_id)

        return cleanup

    def _close_after_error(self, run_id: str) -> None:
        # Either the write error or the delivery timeout owns the diagnostic.
        with contextlib.suppress(Exception):
            self._close_run(run_id)


def jsonl_file(
    *, dir: str | os.PathLike[str] | None = None, path: str | os.PathLike[str] | None = None
) -> Reporter:
    """Writes each event as one line of JSON to a file: the JSON Lines record of a run.

    It keeps its state for each run and writes one file for each run, also when several runs share
    the reporter. Give exactly one of the two options, as a non-empty string or path. A wrong
    option raises a `TypeError` when you create the reporter. An option that is `None` counts as
    not given.

    - `dir`: creates the directory and writes `<dir>/<slug>.<run id>.jsonl`. The slug is the eval
      name, with each run of characters other than letters and numbers (of any script), `_`, `.`
      and `-` replaced by `-`, cut at 200 UTF-8 bytes or 100 characters, whichever comes first.
      The run id is unique, so two evals, two workers or two runs never write one file.
    - `path`: writes exactly this file and creates its parent directories. The file is opened for
      exclusive creation. When it exists, the reporter fails with a message that tells you to
      delete the file or to use `dir`, and the error is in `RunResult.reporter_errors`.

    The file closes after `RunCompleted`, on a write error, or after outstanding I/O when the
    run stops waiting for the reporter. No queued event is written after abandonment. Write and
    close errors appear in `RunResult.reporter_errors`; a write error takes precedence. A lone
    surrogate in text becomes an escape. `ctx.attach` and score data reject non-JSON values when
    the task or scorer makes them, before they can reach a writer.
    """
    return _JsonlFile(run_file_opener("jsonl_file", dir, path, "jsonl"))


def _slug(name: str) -> str:
    """Keeps letters and numbers of any script within the generated filename's limits."""
    kept: list[str] = []
    remaining = _MAX_SLUG_BYTES
    separated = False
    for char in name:
        if char in "_.-" or unicodedata.category(char)[0] in ("L", "N"):
            separated = False
        elif separated:
            continue
        else:
            char = "-"
            separated = True
        remaining -= len(char.encode("utf-8"))
        if remaining < 0:
            break
        kept.append(char)
        if len(kept) == _MAX_SLUG_CHARS or remaining == 0:
            break
    return "".join(kept)


_MARKS = {"pass": "✓", "fail": "✗", "error": "!", "skip": "-", "xfail": "·", "xpass": "?"}


class _Console:
    def __init__(self, write: Callable[[str], None] | None, *, verbose: bool) -> None:
        self._write = write if write is not None else _print
        self._verbose = verbose
        # The title and the lines of each run that has not ended yet, by run id.
        self._runs: dict[str, tuple[str, list[str], dict[str, dict[int, list[Attachment]]]]] = {}

    def on_event(self, event: Event) -> None:
        run_id = event["runId"]
        if event["type"] == "RunStarted":
            self._runs[run_id] = (_title(event), [], {})
        run = self._runs.get(run_id)
        if run is None:
            return
        title, lines, logs = run
        if (
            self._verbose
            and event["type"] == "AttachmentAdded"
            and event["name"] == LOG_ATTACHMENT
            and is_log_entry(event["value"])
        ):
            entries = logs.setdefault(event["caseId"], {}).setdefault(event["trial"], [])
            entries.append(Attachment(event["name"], event["value"]))
        if event["type"] == "CaseCompleted" and (self._verbose or event["outcome"] != "pass"):
            lines.append(_line(event))
            for trial, entries in logs.pop(event["caseId"], {}).items():
                lines.extend(f"    trial {trial}: {text}" for text in format_logs(entries))
        if event["type"] == "CheckCompleted":
            lines.append(_line(event))
        if event["type"] == "RunCompleted":
            del self._runs[run_id]
            if (error := event["summary"].get("error")) is not None:
                lines.append(f"  ! run error ({error['errorClass']}): {error['message']}")
            self._write("\n".join([_header(title, event), *lines]))


def console_reporter(
    *, write: Callable[[str], None] | None = None, verbose: bool | None = False
) -> Reporter:
    """Prints one summary when a run completes: totals, the cases that did not pass, and the checks.

    - `write`: a function that receives the text. Default: `print`. A terminal that cannot show a
      mark prints `?`.
    - `verbose`: a `bool`. When it is true, the summary also lists the cases that passed.
      Default: `False`.

    `None` for an option counts as not given. A `write` that is not a function, and a `verbose` that
    is not a `bool`, raise a `TypeError` when you create the reporter.

    The summary is a header line, then one line for each case that did not pass (every case when
    `verbose` is set), then one line for each check. The header has the title, the count of each
    case outcome, and the run id. The title is the eval name, followed by the labels in brackets
    when there are any. Each line starts with a mark: `✓` pass, `✗` fail, `!` error, `-` skip,
    `·` xfail, `?` xpass. The reporter keeps its state for each run, so one reporter can serve
    several runs.
    """
    __tracebackhide__ = True
    if write is not None and not callable(write):
        raise TypeError(f"console_reporter: write must be a function, got {describe_value(write)}")
    if verbose is not None and not isinstance(verbose, bool):
        raise TypeError(
            f"console_reporter: verbose must be a boolean, got {describe_value(verbose)}"
        )
    return _Console(write, verbose=bool(verbose))


def _print(text: str) -> None:
    try:
        print(text)
    except UnicodeEncodeError:
        # A console or a pipe whose encoding has no `✓`: print what it can show.
        encoding = getattr(sys.stdout, "encoding", None) or "ascii"
        print(text.encode(encoding, "replace").decode(encoding))


def _title(event: RunStarted) -> str:
    """`support-triage [model=..., prompt=...]`: the labels tell runs of one eval apart."""
    pairs = [f"{key}={value}" for key, value in event["labels"].items()]
    return f"{event['evalName']} [{', '.join(pairs)}]" if pairs else event["evalName"]


def _header(title: str, event: RunCompleted) -> str:
    counts = [
        f"{count} {outcome}" for outcome, count in event["summary"]["cases"].items() if count > 0
    ]
    return f"{title}: {', '.join(counts) or 'no cases'} (run {event['runId']})"


def _line(event: CaseCompleted | CheckCompleted) -> str:
    label = event["caseId"] if event["type"] == "CaseCompleted" else f'check "{event["name"]}"'
    reason = event.get("reason")
    return (
        f"  {_MARKS[event['outcome']]} {label}  {event['outcome']}{f'  {reason}' if reason else ''}"
    )
