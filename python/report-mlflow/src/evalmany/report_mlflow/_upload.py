"""Sends finished JSON Lines files to MLflow, through the same mapping as the reporter."""

from __future__ import annotations

import logging
import os
from collections.abc import Sequence
from dataclasses import dataclass

from evalmany.core import read_runs
from evalmany.core.internal import check_paths
from evalmany.core.util import describe_value, error_message

from ._api import Token
from ._connection import DEFAULT_REQUEST_TIMEOUT_MS
from ._history import HistoryEvent, history_records
from ._http import Transport
from ._reporter import MlflowReporter, check_options

_LOG = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class UploadedRun:
    """A run that `upload_jsonl` sent."""

    # The run id of the file.
    run_id: str
    # The id of the MLflow run.
    mlflow_run_id: str


@dataclass(frozen=True, slots=True)
class Skipped:
    """A file, or a run in a file, that `upload_jsonl` did not send, with the reason."""

    file: str
    reason: str


@dataclass(frozen=True, slots=True)
class UploadResult:
    """What `upload_jsonl` did."""

    # The runs that were sent, in the order of the files.
    runs: tuple[UploadedRun, ...]
    # The files, and the runs in files, that were not sent, each with the reason.
    skipped: tuple[Skipped, ...]


async def upload_jsonl(  # noqa: PLR0913 - the options of `mlflow_reporter`, and `paths`
    paths: Sequence[str | os.PathLike[str]],
    *,
    host: str,
    token: Token | None = None,
    experiment_id: str | None = None,
    experiment_name: str | None = None,
    run_name: str | None = None,
    request_timeout_ms: int | None = DEFAULT_REQUEST_TIMEOUT_MS,
    transport: Transport | None = None,
    skip_existing: bool = False,
) -> UploadResult:
    """Sends the runs in finished JSON Lines files to MLflow, through the same mapping as
    `mlflow_reporter`.

    `paths` is a list of files and directories: each file, and the `.jsonl` files under each
    directory, at any depth, in the order of their paths. A file that you name twice is read once.
    The options are those of `mlflow_reporter`, and `skip_existing`.

    With `skip_existing=True`, the upload searches the experiment for each run before it creates the
    run, and skips a run that MLflow already has (the tag `evalmany.run_id` equals its run id). It
    needs the permission to search runs. A search that fails raises. Default: `False`.

    A run that did not finish is skipped. So is a file that has a line that is not a valid evalmany
    event, because a run could miss that line. A path that does not exist (`FileNotFoundError`), a
    wrong option and a failed request raise. The message of a failed request starts with
    `upload_jsonl: <file>:`, and the error behind it is the `__cause__`. The runs that the upload
    sent before the error stay in MLflow. Sending a file twice makes two MLflow runs, unless
    `skip_existing` is true: then the second upload skips each run that MLflow has.
    """
    if not isinstance(skip_existing, bool):
        raise TypeError(
            "upload_jsonl: skip_existing must be True or False, "
            f"got {describe_value(skip_existing)}"
        )
    runs: list[UploadedRun] = []
    skipped: list[Skipped] = []
    # The MLflow runs that exist already, by run id; `None` when the id is not safe to show.
    existing: dict[str, str | None] = {}
    # The reporter comes first, so that a wrong option raises before the upload reads a file.
    reporter = MlflowReporter(
        check_options(
            "upload_jsonl",
            host=host,
            token=token,
            experiment_id=experiment_id,
            experiment_name=experiment_name,
            run_name=run_name,
            request_timeout_ms=request_timeout_ms,
            transport=transport,
        ),
        on_run=lambda run_id, mlflow_run_id: runs.append(UploadedRun(run_id, mlflow_run_id)),
        on_existing=existing.__setitem__ if skip_existing else None,
    )
    check_paths("upload_jsonl", paths)

    for file, file_runs, problems in (
        (found.file, found.runs, found.problems) for found in read_runs(paths)
    ):
        # A run in this file could miss the line that the reader left out, and its metrics would
        # be wrong.
        damaged = next((problem for problem in problems if problem.line is not None), None)
        if damaged is not None:
            skipped.append(Skipped(file, f"line {damaged.line}: {damaged.reason}"))
            continue
        skipped.extend(Skipped(file, problem.reason) for problem in problems)
        for run in file_runs:
            if not run.complete:
                reason = f"run {run.run_id} did not finish: it has no RunCompleted event"
                skipped.append(Skipped(file, reason))
                continue
            events = history_records(run.events)
            if isinstance(events, str):
                skipped.append(Skipped(file, f"run {run.run_id}: {events}"))
            else:
                await _send(reporter, file, events)
                if run.run_id in existing:
                    # Only the two ids go into the text, and `found` is `None` for an unsafe id.
                    found = existing.pop(run.run_id)
                    shown = "a run with an unprintable ID" if found is None else f"run {found}"
                    reason = f"run {run.run_id} is already in MLflow as {shown} (skip_existing)"
                    _LOG.info("%s", reason)
                    skipped.append(Skipped(file, reason))
    return UploadResult(tuple(runs), tuple(skipped))


async def _send(reporter: MlflowReporter, file: str, events: Sequence[HistoryEvent]) -> None:
    try:
        for event in events:
            await reporter.on_event(event)
    except Exception as error:
        raise RuntimeError(f"upload_jsonl: {file}: {error_message(error)}") from error
