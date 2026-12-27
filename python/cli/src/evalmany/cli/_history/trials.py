"""Read the selected trials' evidence from their source JSONL.

`read_runs` of core finds and reads the files again, for the runs of the report only.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, cast

from evalmany.cli._history.decode import DecodedEvent, TrialEvent, projected_files
from evalmany.cli._history.read import valid_spans
from evalmany.cli._history.types import (
    HistoryRun,
    LogEntry,
    TrialOutcome,
    TrialRecord,
    TrialRecordsByRun,
)
from evalmany.cli._model._counts import safe_count
from evalmany.core import ReadEvent, ReadRun
from evalmany.core.adapter import LOG_ATTACHMENT, is_log_entry
from evalmany.core.internal import MAX_LOG_BYTES, js_number, json_text

# A trial is its case id and its number.
_TrialKey = tuple[str, int]


@dataclass(slots=True)
class _LogGroup:
    """The valid log entries of one started trial, and their size."""

    case_id: str
    trial: int
    logs: list[LogEntry] = field(default_factory=list)
    sequences: set[float] = field(default_factory=set)
    size: int = 0


def read_trials(
    runs: Sequence[HistoryRun], on_warning: Callable[[str], None], *, details: bool = False
) -> TrialRecordsByRun:
    """Read spans and logs, including logs of trials that did not complete.

    HTML also needs scores, errors and the recorded input and output of the task call.
    """
    run_ids = list(dict.fromkeys(run["runId"] for run in runs))
    files = list(dict.fromkeys(run["file"] for run in runs))
    trials: TrialRecordsByRun = {}
    attachments = [LOG_ATTACHMENT, "run"] if details else [LOG_ATTACHMENT]
    for found, projected in projected_files(files, attachments=attachments, run_ids=run_ids):
        for run in found.runs:
            groups, warnings = _log_evidence(run)
            for warning in warnings:
                on_warning(f"{found.file}: run {run.run_id}: {warning}")
            trials[run.run_id] = _case_trials(run, groups, projected, details=details)
    return trials


def _case_trials(
    run: ReadRun,
    groups: Sequence[_LogGroup],
    projected: dict[int, DecodedEvent],
    *,
    details: bool,
) -> dict[str, list[TrialRecord]]:
    """The completed trials and any started trials with logs but no completion."""
    cases: dict[str, list[TrialRecord]] = {}
    records: dict[_TrialKey, TrialRecord] = {}
    for event in run.events:
        _add_completed_trial(event, cases, records, projected, details=details)
    for group in groups:
        _add_trial_logs(group, cases, records)
    if details:
        for attachment in run.attachments:
            if attachment.get("name") != "run":
                continue
            key = _trial_key(attachment.get("caseId"), attachment.get("trial"))
            call = attachment.get("value")
            record = records.get(key) if key is not None else None
            if record is not None and isinstance(call, dict) and "input" in call:
                _normalize_call(call)
                record["run"] = call
    for case_records in cases.values():
        case_records.sort(key=lambda record: record["trial"])
    return cases


def _normalize_call(call: dict[str, Any]) -> None:
    """Normalize the owned attachment for display, as JSON.stringify writes it."""
    stack: list[Any] = [call]
    while stack:
        container = stack.pop()
        entries = container.items() if isinstance(container, dict) else enumerate(container)
        for key, value in entries:
            if isinstance(value, float) and not math.isfinite(value):
                container[key] = None
            elif isinstance(value, dict | list):
                stack.append(value)


def _add_completed_trial(
    event: ReadEvent,
    cases: dict[str, list[TrialRecord]],
    records: dict[_TrialKey, TrialRecord],
    projected: dict[int, DecodedEvent],
    *,
    details: bool,
) -> None:
    if event["type"] != "TrialCompleted":
        return
    decoded = projected[id(event)]
    assert isinstance(decoded, TrialEvent)
    record = cast(
        "TrialRecord",
        {"trial": decoded.trial, "outcome": cast("TrialOutcome", decoded.outcome)},
    )
    if details:
        record["scores"] = decoded.scores
        if decoded.error is not None:
            record["error"] = decoded.error
    spans = valid_spans(event.get("spans"))
    if spans is not None:
        record["spans"] = spans
    records[decoded.case_id, decoded.trial] = record
    cases.setdefault(decoded.case_id, []).append(record)


def _add_trial_logs(
    group: _LogGroup, cases: dict[str, list[TrialRecord]], records: dict[_TrialKey, TrialRecord]
) -> None:
    record = records.get((group.case_id, group.trial))
    if record is None:
        record = {"trial": group.trial}
        records[group.case_id, group.trial] = record
        cases.setdefault(group.case_id, []).append(record)
    record["logs"] = sorted(group.logs, key=lambda entry: entry["sequence"])


def _trial_key(case_id: object, trial: object) -> _TrialKey | None:
    """The key of a trial, or `None` when the values are no case id and no trial number. A trial
    number is a safe integer from 1; a number with no fraction, such as `1.0`, is the number that
    it is in JavaScript."""
    if isinstance(case_id, str) and safe_count(trial) and trial >= 1:
        return case_id, int(trial)
    return None


def _log_evidence(run: ReadRun) -> tuple[list[_LogGroup], list[str]]:
    """The log entries of the started trials of the run, and a warning for entries that cannot be
    used and for a gap in the sequence numbers of a trial. An entry is used when it is valid, has
    a sequence number that its trial has not used, and fits in `MAX_LOG_BYTES` with the entries
    before it."""
    started = {
        key
        for key in (
            _trial_key(event.get("caseId"), event.get("trial"))
            for event in run.events
            if event["type"] == "TrialStarted"
        )
        if key is not None
    }
    groups: dict[_TrialKey, _LogGroup] = {}
    invalid = 0
    for attachment in run.attachments:
        if attachment.get("name") != LOG_ATTACHMENT:
            continue
        key = _trial_key(attachment.get("caseId"), attachment.get("trial"))
        raw = attachment.get("value")
        if key is None or key not in started or not is_log_entry(raw):
            invalid += 1
            continue
        entry = cast("LogEntry", raw)
        group = groups.get(key)
        if group is None:
            group = _LogGroup(*key)
        size = len(json_text(entry).encode("utf-8"))
        if entry["sequence"] in group.sequences or group.size + size > MAX_LOG_BYTES:
            invalid += 1
            continue
        group.logs.append(entry)
        group.sequences.add(entry["sequence"])
        group.size += size
        groups[key] = group
    warnings = (
        [f"{invalid} malformed or over-limit evalmany.log.v1 attachment(s); skipped"]
        if invalid
        else []
    )
    warnings.extend(
        f"log sequence has a gap in case {json_text(group.case_id)} trial {js_number(group.trial)}"
        for group in groups.values()
        if any(sequence != index + 1 for index, sequence in enumerate(sorted(group.sequences)))
    )
    return list(groups.values()), warnings
