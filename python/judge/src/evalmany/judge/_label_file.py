"""Select recorded judge verdicts for human review and read the completed labels."""

from __future__ import annotations

import re
from collections.abc import Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import NamedTuple, NotRequired, TypedDict, TypeGuard

from evalmany.core import ReadRun
from evalmany.core.internal import parse_json_line, utf16_order, whole_number
from evalmany.core.util import canonical_json, describe_value

_MAX_LIMIT = 1_000
_MARGIN = 0.05
_MARGIN_TOLERANCE = 1e-12
_Label = bool | str


@dataclass(frozen=True, slots=True)
class LabelExport:
    """The result of `export_labels`: the file to fill in and what it left out.

    `omitted` counts eligible outputs cut by the limit; `skipped` counts selected outputs that
    cannot be written as strict JSON.
    """

    jsonl: str
    rows: int
    omitted: int
    skipped: int


@dataclass(frozen=True, slots=True)
class LabelFile:
    """A filled-in label file: the recorded run and its JSON Lines text.

    `labels` lists the allowed class labels. Omit it to use JSON booleans.
    """

    run: ReadRun
    jsonl: str
    labels: Sequence[str] | None = None


class _Verdict(TypedDict):
    name: str
    version: str
    label: _Label
    value: int | float
    threshold: NotRequired[int | float]


class _Evidence(NamedTuple):
    input: object
    output: object


class _Trial(NamedTuple):
    id: str
    case_id: str
    number: int
    verdicts: list[_Verdict]
    evidence: _Evidence | None
    spans: object


class _Event(NamedTuple):
    case_id: str
    number: int
    fields: Mapping[str, object]


def export_labels(run: ReadRun, *, limit: int | float = 100) -> LabelExport:
    """Select outputs for human review without calling a scorer. Default limit: 100 rows."""
    count = whole_number(limit)
    if count is None or not 1 <= count <= _MAX_LIMIT:
        raise ValueError(
            f"limit must be a whole number from 1 to {_MAX_LIMIT}, got {describe_value(limit)}"
        )
    selected = sorted(
        _selected_trials(run), key=lambda item: (utf16_order(item[0].case_id), item[0].number)
    )
    lines: list[str] = []
    omitted = skipped = 0
    for trial, evidence in selected:
        line = _row_text(trial, evidence)
        if line is None:
            skipped += 1
        elif len(lines) < count:
            lines.append(line + "\n")
        else:
            omitted += 1
    return LabelExport("".join(lines), len(lines), omitted, skipped)


def _selected_trials(run: ReadRun) -> Iterator[tuple[_Trial, _Evidence]]:
    start: Mapping[str, object] = run.events[0] if run.events else {}
    if (
        start.get("type") != "RunStarted"
        or start.get("runId") != run.run_id
        or start.get("form") != "definition"
    ):
        raise TypeError(
            "label files require a recorded definition-form run: a test-form body may score a "
            "value other than the recorded output; pass LabeledOutput rows to calibrate directly"
        )
    attachments = _by_trial(run, (event for event in run.attachments if event["name"] == "run"))
    completions = _by_trial(
        run, (event for event in run.events if event["type"] == "TrialCompleted")
    )
    cases: dict[str, list[_Trial]] = {}
    for trial_id, completion in completions.items():
        if completion is None or (trial_id in attachments and attachments[trial_id] is None):
            continue
        case_id, number, event = completion
        if event.get("outcome") not in ("pass", "fail"):
            continue
        verdicts = _verdicts(event.get("scores"))
        if not verdicts:
            continue
        attachment = attachments.get(trial_id)
        evidence = _evidence_of(attachment.fields.get("value")) if attachment else None
        cases.setdefault(case_id, []).append(
            _Trial(trial_id, case_id, number, verdicts, evidence, event.get("spans"))
        )
    for trials in cases.values():
        disagrees = _has_disagreement(trials)
        for trial in trials:
            if trial.evidence is not None and (
                disagrees or any(_near_threshold(verdict) for verdict in trial.verdicts)
            ):
                yield trial, trial.evidence


def _row_text(trial: _Trial, evidence: _Evidence) -> str | None:
    try:
        return canonical_json(
            {
                "id": trial.id,
                "caseId": trial.case_id,
                "trial": trial.number,
                "input": evidence.input,
                "output": evidence.output,
                "verdicts": trial.verdicts,
                "label": None,
            }
        )
    except TypeError:
        return None


def _by_trial(run: ReadRun, events: Iterable[Mapping[str, object]]) -> dict[str, _Event | None]:
    indexed: dict[str, _Event | None] = {}
    for event in events:
        if event["runId"] != run.run_id:
            continue
        case_id = event.get("caseId")
        number = whole_number(event.get("trial"))
        if not isinstance(case_id, str) or not case_id or number is None or not 1 <= number < 2**53:
            continue
        trial_id = canonical_json([run.run_id, case_id, number])
        indexed[trial_id] = None if trial_id in indexed else _Event(case_id, number, event)
    return indexed


def _evidence_of(value: object) -> _Evidence | None:
    if isinstance(value, dict) and "input" in value and "output" in value:
        return _Evidence(value["input"], value["output"])
    return None


def _proportion(value: object) -> TypeGuard[int | float]:
    return isinstance(value, int | float) and not isinstance(value, bool) and 0 <= value <= 1


def _verdicts(scores: object) -> list[_Verdict]:
    if not isinstance(scores, list):
        return []
    return [verdict for score in scores if (verdict := _verdict_of(score)) is not None]


def _verdict_of(score: object) -> _Verdict | None:
    if not isinstance(score, dict):
        return None
    name, version, value, passed, data = (
        score.get("name"),
        score.get("version"),
        score.get("value"),
        score.get("pass"),
        score.get("data"),
    )
    if (
        not isinstance(name, str)
        or not isinstance(version, str)
        or not _proportion(value)
        or not isinstance(passed, bool)
        or not isinstance(data, dict)
        or not isinstance(data.get("judge"), dict)
    ):
        return None
    raw_label = data.get("label")
    label = raw_label if isinstance(raw_label, str) and raw_label else passed
    verdict = _Verdict(name=name, version=version, value=value, label=label)
    threshold = data.get("threshold")
    if isinstance(label, bool) and _proportion(threshold):
        verdict["threshold"] = threshold
    return verdict


def _near_threshold(verdict: _Verdict) -> bool:
    threshold = verdict.get("threshold")
    return (
        threshold is not None and abs(verdict["value"] - threshold) <= _MARGIN + _MARGIN_TOLERANCE
    )


def _has_disagreement(trials: Sequence[_Trial]) -> bool:
    passed: bool | None = None
    label: str | None = None
    for trial in trials:
        for verdict in trial.verdicts:
            value = verdict["label"]
            if isinstance(value, bool):
                if passed is not None and value != passed:
                    return True
                passed = value
            else:
                if label is not None and value != label:
                    return True
                label = value
    return False


class LabeledTrial(NamedTuple):
    id: str
    input: object
    output: object
    label: _Label
    spans: object


def read_label_file(file: LabelFile) -> list[LabeledTrial]:
    if not isinstance(file.jsonl, str):
        raise TypeError(
            f"calibrate: jsonl must be the label file text, got {describe_value(file.jsonl)}"
        )
    labels = _vocabulary(file.labels)
    by_id = {trial.id: (trial, evidence) for trial, evidence in _selected_trials(file.run)}
    results: list[LabeledTrial] = []
    seen: set[str] = set()
    for number, line in enumerate(re.split(r"\r\n|\n|\r", file.jsonl), 1):
        if not line.strip(" \t"):
            continue
        prefix = f"calibrate: row {number}"
        row = _parse_row(line, prefix)
        trial_id = row.get("id")
        match = by_id.get(trial_id) if isinstance(trial_id, str) else None
        if match is None or _row_text(*match) is None:
            raise TypeError(
                f"{prefix}: id {describe_value(trial_id)} does not match a trial selected from "
                "this run; use the exported id"
            )
        label = _read_label(row.get("label"), labels, prefix)
        trial, evidence = match
        if trial.id in seen:
            raise TypeError(
                f"{prefix}: duplicate id {describe_value(trial.id)}; keep one row per trial"
            )
        seen.add(trial.id)
        results.append(LabeledTrial(trial.id, evidence.input, evidence.output, label, trial.spans))
    if not results:
        raise TypeError("calibrate: no label rows; fill an exported label file")
    return results


def _parse_row(line: str, prefix: str) -> Mapping[str, object]:
    row, reason = parse_json_line(line, unique_keys=True)
    if reason is not None:
        raise TypeError(f"{prefix}: {reason}")
    if not isinstance(row, dict):
        raise TypeError(f"{prefix}: expected a JSON object")
    return row


def _vocabulary(labels: Sequence[str] | None) -> set[str] | None:
    if labels is None:
        return None
    if (
        isinstance(labels, Sequence)
        and not isinstance(labels, str)
        and labels
        and all(isinstance(label, str) and label for label in labels)
    ):
        allowed = set(labels)
        if len(allowed) == len(labels):
            return allowed
    raise TypeError(
        "calibrate: labels must be a list of distinct nonempty strings, "
        f"got {describe_value(labels)}"
    )


def _read_label(value: object, labels: set[str] | None, prefix: str) -> _Label:
    if labels is None and isinstance(value, bool):
        return value
    if labels is not None and isinstance(value, str) and value in labels:
        return value
    expected = (
        "a JSON boolean (true or false)"
        if labels is None
        else describe_value(sorted(labels, key=utf16_order))
    )
    raise TypeError(f"{prefix}: label {describe_value(value)} is not allowed; use {expected}")
