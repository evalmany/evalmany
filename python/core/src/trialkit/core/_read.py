"""The reader of JSON Lines files of events: `read_runs`.

It is the twin of `readRuns` in `@trialkit/core/node`. It follows that function rule by rule, so
that the two languages find the same runs and the same problems, with the same reasons, in one
file. Two readers of one file format must not disagree, so every Python package that reads the
files of `jsonl_file` uses this one.
"""

from __future__ import annotations

import os
import stat
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal, NoReturn, cast

from trialkit.core._events import (
    SCHEMA_VERSION,
    AttachmentAdded,
    CaseCompleted,
    CaseStarted,
    CheckCompleted,
    RunCompleted,
    RunStarted,
    TrialCompleted,
    TrialStarted,
)
from trialkit.core._jsonl import INVALID_JSON, Unreadable, content_lines, parse_json_line
from trialkit.core._jsontext import describe_value, utf16_order
from trialkit.core._util import (
    check_paths,
    is_plain_object,
    plain_result,
    require_plain_function,
)

# An event that `read_runs` returns in `ReadRun.events`: every event except `Attachment`, which can
# be large. The ones that you ask for are in `ReadRun.attachments`.
ReadEvent = (
    RunStarted
    | CaseStarted
    | TrialStarted
    | TrialCompleted
    | CaseCompleted
    | CheckCompleted
    | RunCompleted
)

CUT_OFF = f"{INVALID_JSON} (the line is cut off, or the file is not JSON Lines)"

# The fields that the schema requires in each event besides `type`, `schemaVersion` and `runId`,
# which the reader checks first (the `required` lists of `spec/schemas/events.schema.json`). It
# checks that they are there, not their values. `Attachment` has no entry, because the reader
# skips it. A test compares this table with the schema.
REQUIRED_FIELDS: Mapping[str, tuple[str, ...]] = {
    "RunStarted": ("time", "evalName", "dataset", "library", "policy", "labels"),
    "CaseStarted": ("time", "caseId", "tags"),
    "TrialStarted": ("time", "caseId", "trial"),
    "TrialCompleted": ("time", "caseId", "trial", "outcome", "scores", "durationMs"),
    "CaseCompleted": ("time", "caseId", "outcome", "passes", "failures", "errors"),
    "CheckCompleted": ("time", "name", "outcome"),
    "RunCompleted": ("time", "summary"),
}

# What `value.get` gives for a field that is not there, as `undefined` is in JavaScript.
_MISSING = object()


@dataclass(frozen=True, slots=True)
class ReadRun:
    """One run, as one file holds it."""

    run_id: str
    # The events of the run in file order. The first is `RunStarted`; `AttachmentAdded` is excluded.
    events: list[ReadEvent]
    # The `AttachmentAdded` events requested by `attachments`, as parsed, in file order.
    # The list is empty when none were requested.
    attachments: list[AttachmentAdded]
    # `True` when the run has its `RunCompleted` event. `False` when the writer stopped before it.
    complete: bool


@dataclass(frozen=True, slots=True)
class ReadProblem:
    """Something that the reader left out, with the reason."""

    reason: str
    # The number of the line, from 1, when the problem is about one line.
    line: int | None = None


@dataclass(frozen=True, slots=True)
class FileRuns:
    """What the reader found in one file."""

    file: str
    # The runs of this file that no earlier file has.
    runs: list[ReadRun]
    # The lines, the runs and the file that the reader left out.
    problems: list[ReadProblem]
    # Why this file has no usable run, before cross-file deduplication.
    status: Literal["unreadable", "empty", "unusable"] | None = None


@dataclass(slots=True)
class _Collected:
    events: list[ReadEvent]
    attachments: list[AttachmentAdded] = field(default_factory=list)
    complete: bool = False


def read_runs(
    paths: Sequence[str | os.PathLike[str]],
    *,
    attachments: Sequence[str] | None = None,
    run_ids: Sequence[str] | None = None,
    check: Callable[[ReadEvent], str | None] | None = None,
) -> Iterator[FileRuns]:
    """Reads the runs from JSON Lines files, such as the files that `jsonl_file` writes.

    `paths` is a list or tuple of non-empty strings or paths. Each one is a file, or a directory.
    For a directory, the reader takes the `.jsonl` files under it, at any depth. A symbolic link to
    a file is a file, and the reader does not follow a link to a directory. It reads each file
    once, whatever its names are: it sorts the paths, and then skips a path whose real path (after
    the links) it has read already. Any other value than a list or tuple of paths raises a
    `TypeError` when you call the function. A path that does not exist raises `FileNotFoundError`
    when the iteration starts.

    `attachments` is a list or tuple of strings: the names of the `AttachmentAdded` events to keep.
    An `Attachment` can be large, so the reader leaves it out unless you name it. `None` is the
    default: it keeps none. A kept event is in `ReadRun.attachments`, as parsed, in file order. The
    reader keeps an `Attachment` only when its run has an earlier event in the same file and has no
    `RunCompleted` yet. It leaves out any other `Attachment`, with no problem, so an `Attachment`
    never starts a run and never ends one. It does not check the fields of an `Attachment`. Any
    other value than a list or tuple of strings raises a `TypeError` when you call the function.

    `run_ids` is a list or tuple of non-empty strings, or `None` to include all runs. An empty list
    selects none. Lines with an unselected run id, including attachments, are omitted silently.

    `check` is a function that gets each event except `AttachmentAdded`, after the checks of the
    reader. It returns why the event cannot be used, or `None` when it can. The reader leaves such
    an event out and reports the reason with the number of its line, as for any other invalid line.
    It does not call `check` for a line of an unselected run. Any other value than a function or
    `None` raises a `TypeError` when you call the function.

    It returns an iterator with one `FileRuns` for each file, in the order of the file paths, as
    JavaScript sorts them: by UTF-16 code units, not by code points. It reads one file at a time,
    so that a long history does not sit in memory.

    A line that is not a valid event of this schema version is left out, and so is an event that
    lacks a field that the schema requires. A line is not valid when it is not JSON (`NaN` and
    `Infinity` are not JSON), and when its lists and dicts nest deeper than 500 levels: that limit
    is the same as in the TypeScript reader, and below what `json` can parse. A number is the one
    that JavaScript reads: an integer of 16 digits or more is rounded to the double that holds it,
    and one that no double holds is `math.inf` (`-math.inf`), whatever its length is. The reader
    groups the events by run id. It keeps a run only when its first event is `RunStarted`, and it
    leaves out an event after `RunCompleted`. A run that is in more than one file comes from the
    first file only, with its attachments. Each of these cases is a `ReadProblem`, except the
    `AttachmentAdded` events that the reader leaves out. The problems of a file are the same with
    `attachments` and without it. The reader never raises for a file that it cannot use.
    """
    check_paths("read_runs", paths)
    _check_attachments(attachments)
    _check_run_ids(run_ids)
    if check is not None:
        require_plain_function("read_runs: check", check)
    return _read(
        paths, frozenset(attachments or ()), None if run_ids is None else frozenset(run_ids), check
    )


def _check_attachments(attachments: object) -> None:
    """Raises a `TypeError` unless `attachments` is `None`, or a list or tuple of strings."""
    if attachments is not None and not (
        isinstance(attachments, list | tuple) and all(isinstance(name, str) for name in attachments)
    ):
        raise TypeError(
            f"read_runs: attachments must be a list of strings, got {describe_value(attachments)}"
        )


def _check_run_ids(run_ids: object) -> None:
    if run_ids is not None and not (
        isinstance(run_ids, list | tuple)
        and all(isinstance(run_id, str) and run_id != "" for run_id in run_ids)
    ):
        raise TypeError(
            f"read_runs: run_ids must be a list of non-empty strings, got {describe_value(run_ids)}"
        )


def _read(
    paths: Sequence[str | os.PathLike[str]],
    names: frozenset[str],
    run_ids: frozenset[str] | None,
    check: Callable[[ReadEvent], str | None] | None,
) -> Iterator[FileRuns]:
    first_file_of: dict[str, str] = {}
    for file in _find_files(paths):
        found = _read_file_runs(file, names, run_ids, check)
        runs, problems = found.runs, found.problems
        fresh: list[ReadRun] = []
        for run in runs:
            first = first_file_of.get(run.run_id)
            if first is None:
                first_file_of[run.run_id] = file
                fresh.append(run)
            else:
                problems.append(ReadProblem(f"run {run.run_id} is also in {first}"))
        yield FileRuns(file, fresh, problems, found.status)


def _find_files(paths: Sequence[str | os.PathLike[str]]) -> list[str]:
    """Each path that is a file, and the `.jsonl` files under each directory, each file once.

    The paths are in the order of UTF-16 code units, as TypeScript sorts them. A path with the real
    path (after the symbolic links) of an earlier path is a repeat, and the earlier path stays.
    """
    found: list[str] = []
    for path in paths:
        text = os.fspath(path)
        if os.path.isfile(text):
            found.append(text)
        else:
            # `os.stat` raises for a path that does not exist, as `os.walk` would not. The walk
            # lists a symbolic link to a file as a file (also one that points nowhere), and it does
            # not follow a link to a directory.
            os.stat(text)
            for directory, _, names in os.walk(text, onerror=_raise):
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
    files: dict[str, str] = {}
    for file in sorted(found, key=utf16_order):
        files.setdefault(os.path.realpath(file), file)
    return list(files.values())


def _raise(error: OSError) -> NoReturn:
    raise error


def _read_file_runs(
    file: str,
    names: frozenset[str],
    run_ids: frozenset[str] | None,
    check: Callable[[ReadEvent], str | None] | None,
) -> FileRuns:
    """The runs of one file, and what is wrong with the file."""
    collected: dict[str, _Collected] = {}
    problems: list[ReadProblem] = []
    last = 0
    try:
        for number, text in content_lines(file):
            last = number
            reason = _add_line(collected, text, names, run_ids, check)
            if reason is not None:
                problems.append(ReadProblem(reason, number))
    except Unreadable as error:
        return FileRuns(file, [], [ReadProblem(f"cannot read the file ({error})")], "unreadable")
    if last == 0:
        return FileRuns(file, [], [ReadProblem("the file is empty")], "empty")

    # A writer that stops in the middle of a line leaves the last line cut off.
    if problems and problems[-1].line == last and problems[-1].reason == INVALID_JSON:
        problems[-1] = ReadProblem(CUT_OFF, last)

    runs: list[ReadRun] = []
    for run_id, run in collected.items():
        if run.events[0]["type"] == "RunStarted":
            runs.append(ReadRun(run_id, run.events, run.attachments, run.complete))
        else:
            problems.append(ReadProblem(f"run {run_id} has no RunStarted event"))
    return FileRuns(file, runs, problems, "unusable" if not runs and problems else None)


def _add_line(
    runs: dict[str, _Collected],
    text: str,
    names: frozenset[str],
    run_ids: frozenset[str] | None,
    check: Callable[[ReadEvent], str | None] | None,
) -> str | None:
    """Adds the event on the line to its run. Returns why the line cannot be used, or `None`."""
    value, problem = parse_json_line(text)
    if problem is not None:
        return problem
    if run_ids is not None and isinstance(value, dict):
        run_id = value.get("runId")
        if isinstance(run_id, str) and run_id != "" and run_id not in run_ids:
            return None
    event = _event_of(value)
    if isinstance(event, str):
        return event
    if event["type"] == "AttachmentAdded":
        _keep_attachment(runs, cast("AttachmentAdded", event), names)
        return None
    # The reader checks that the required fields are there, not their values, as in TypeScript.
    # A `check` that gives a reason leaves the event out, as an invalid line.
    reason = (
        None if check is None else plain_result("read_runs: check", check(cast("ReadEvent", event)))
    )
    return reason if reason is not None else _add_event(runs, cast("ReadEvent", event))


def _keep_attachment(
    runs: dict[str, _Collected], event: AttachmentAdded, names: frozenset[str]
) -> None:
    """Keeps the `AttachmentAdded` event when its name is wanted and its run is open in this file.

    Any other `Attachment` is left out, and it is no problem. It never starts a run, never ends
    one, and its fields are not checked, so its name may be any value.
    """
    run = runs.get(event["runId"])
    name = event.get("name")
    if run is not None and not run.complete and isinstance(name, str) and name in names:
        run.attachments.append(event)


def _event_of(value: object) -> dict[str, Any] | str:
    """The parsed line as an event, or why it is not an event that this reader supports."""
    if not is_plain_object(value) or not isinstance(value.get("type"), str):
        return "not a trialkit event"
    version = value.get("schemaVersion", _MISSING)
    if (
        isinstance(version, bool)
        or not isinstance(version, int | float)
        or version != SCHEMA_VERSION
    ):
        shown = "undefined" if version is _MISSING else describe_value(version)
        return f"schemaVersion {shown} is not supported"
    run_id = value.get("runId")
    if not isinstance(run_id, str) or run_id == "":
        return "no run id"
    missing = [
        field for field in REQUIRED_FIELDS.get(value["type"], ()) if value.get(field) is None
    ]
    if missing:
        return f"{value['type']} has no {', '.join(missing)}"
    return cast("dict[str, Any]", value)


def _add_event(runs: dict[str, _Collected], event: ReadEvent) -> str | None:
    """Adds the event to its run. Returns why it cannot be added, or `None`."""
    run_id = event["runId"]
    run = runs.get(run_id)
    if run is None:
        run = runs[run_id] = _Collected([])
    # RunCompleted is the last event of a run, so a later event is from a second copy of the run.
    if run.complete:
        return f"an event after RunCompleted of run {run_id}"
    if event["type"] == "RunStarted" and run.events:
        return f"RunStarted is not the first event of run {run_id}"
    run.events.append(event)
    run.complete = event["type"] == "RunCompleted"
    return None
