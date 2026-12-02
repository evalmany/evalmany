"""The mapping from trialkit events to MLflow tags, params, metrics and assessments.

This is the Python twin of `mapping.ts` in `@trialkit/report-mlflow`. The files in
`spec/fixtures/mlflow` pin the result, so the two languages send the same requests. A name that
comes from your data is made safe for MLflow in the same way in both languages: the length of a
key, the hash and the order are those of UTF-16 code units, as in JavaScript.
"""

from __future__ import annotations

import hashlib
import math
import re
import time
import unicodedata
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date
from typing import TYPE_CHECKING, Any, TypedDict

from trialkit.core import (
    ErrorEvent,
    RunCompleted,
    RunStarted,
    ScoreEvent,
    TrialCompleted,
    wilson,
)
from trialkit.core.internal import (
    PassRateCounts,
    javascript_items,
    js_number,
    json_text,
    utf16_order,
)
from trialkit.core.util import is_plain_object

from ._history import CASE_OUTCOMES, CHECK_OUTCOMES

if TYPE_CHECKING:
    from ._history import HistoryEnd, HistoryError, HistoryStart, HistoryTrial

# The name of the assessment of a trial that ended in `error`: no scorer made it.
_ERROR_ASSESSMENT = "trialkit_error"
# The longest stack trace of an assessment error: MLflow's `assessments.proto`.
_MAX_STACK = 1000
# The metadata key with which MLflow links an assessment to the run that made it.
_SOURCE_RUN = "mlflow.assessment.sourceRunId"

# MLflow refuses a key of more than 250 characters: `MAX_ENTITY_KEY_LENGTH` in
# `mlflow/utils/validation.py`.
_MAX_KEY = 250
# The room that a name has in a key: 250 characters, less the fixed text around the name.
_LABEL_ROOM = _MAX_KEY - len("trialkit.label.")
_JUDGE_ROOM = _MAX_KEY - len("judge..promptHash")
_TAG_ROOM = _MAX_KEY - len("tag..trials.pass_rate.high")

_JUDGE_FIELDS = ("model", "template", "promptHash")
_EPOCH = date(1970, 1, 1)
_RFC_3339 = re.compile(
    r"(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?"
    r"(?:([Zz])|([+-])(\d{2}):(\d{2}))"
)


class Entry(TypedDict):
    """A param or a tag."""

    key: str
    value: str


class Metric(TypedDict):
    key: str
    value: float
    # Milliseconds since the epoch.
    timestamp: int
    step: int


@dataclass(frozen=True, slots=True)
class PendingAssessment:
    """One assessment, ready to send to its trace."""

    trace_id: str
    body: dict[str, Any]


@dataclass(slots=True)
class RateTally:
    """Count each completed case once in the run and once per distinct sanitized tag."""

    total: PassRateCounts = field(default_factory=PassRateCounts)
    groups: dict[str, PassRateCounts] = field(default_factory=dict)

    def add(self, outcome: str, passes: int, failures: int, tags: Sequence[str] = ()) -> None:
        self.total.add(outcome, passes, failures)
        for key in set(map(safe_key, tags)):
            group = self.groups.get(key)
            if group is None:
                group = PassRateCounts()
                self.groups[key] = group
            group.add(outcome, passes, failures)


def safe_key(text: str) -> str:
    """The text as a key that MLflow accepts.

    MLflow accepts letters, digits, `_`, `-`, `.` and spaces in the key of a metric, a param and a
    tag. It also accepts `/` and `:`, but a server on Windows rejects `:`, and `/` can make a key
    that stands for another path. Any other character, and `/` and `:`, becomes `_`. A letter or a
    digit of any script stays: the check is the Unicode category, for each code point.
    """
    return "".join(
        char if char in "_ .-" or unicodedata.category(char)[0] in ("L", "N") else "_"
        for char in text
    )


def utf16_length(text: str) -> int:
    """The length of the text in UTF-16 code units: what `String.length` of JavaScript counts."""
    return len(text) + sum(1 for char in text if ord(char) > 0xFFFF)


def _cut(text: str, units: int) -> str:
    """The longest start of the text that has at most `units` UTF-16 code units.

    It never cuts a character in two: a pair of surrogates stays whole or goes.
    """
    used = 0
    for index, char in enumerate(text):
        used += 2 if ord(char) > 0xFFFF else 1
        if used > units:
            return text[:index]
    return text


def _short_hash(text: str) -> str:
    """The 32-bit FNV-1a hash of the UTF-16 code units of the text, as 8 hex digits.

    It tells names apart. It is no secret. The units are those of JavaScript, so that the two
    languages give the same digits for every name.
    """
    value = 0x811C9DC5
    data = text.encode("utf-16-le", "surrogatepass")
    for index in range(0, len(data), 2):
        value = ((value ^ (data[index] | data[index + 1] << 8)) * 0x01000193) & 0xFFFFFFFF
    return f"{value:08x}"


def key_segment(name: str, room: int, taken: set[str]) -> str:
    """The part of a metric key that comes from a case tag.

    It is the name with `safe_key` applied, at most `room` characters long. A name that is too
    long, or that gives a segment that `taken` already has, ends in `_` and a hash of the original
    name, so that two names stay two keys, and the same name gives the same key in every run. The
    first name that gets a segment keeps it. The function adds the segment to `taken`.
    """
    safe = safe_key(name)
    segment = safe
    if utf16_length(safe) > room or safe in taken:
        suffix = f"_{_short_hash(name)}"
        segment = _cut(safe, max(0, room - len(suffix))) + suffix
        # Only a clash of two 32-bit hashes gets here: a counter settles it.
        counter = 2
        while segment in taken:
            numbered = f"{suffix}_{counter}"
            segment = _cut(safe, max(0, room - len(numbered))) + numbered
            counter += 1
    taken.add(segment)
    return segment


def _dimension_segment(name: str, room: int) -> str:
    """Label and judge dimensions do not depend on other observed names."""
    safe = safe_key(name)
    if safe == name and utf16_length(safe) <= room and re.search(r"_h[0-9a-f]{64}\Z", safe) is None:
        return safe
    suffix = "_h" + hashlib.sha256(json_text(name).encode("utf-8")).hexdigest()
    return _cut(safe, room - len(suffix)) + suffix


def millis(text: str) -> int:
    """Milliseconds since the epoch for an RFC 3339 time. The current time when it is no time."""
    match = _RFC_3339.fullmatch(text)
    if match is not None:
        parsed = _parse(match)
        if parsed is not None:
            return parsed
    return time.time_ns() // 1_000_000


def _parse(match: re.Match[str]) -> int | None:
    year, month, day, hour, minute, second = (int(match[index]) for index in range(1, 7))
    if hour > 23 or minute > 59 or second > 59:
        return None
    try:
        days = (date(year, month, day) - _EPOCH).days
    except ValueError:
        return None
    offset = 0
    if match[8] is None:
        offset_hours, offset_minutes = int(match[10]), int(match[11])
        if offset_hours > 23 or offset_minutes > 59:
            return None
        offset = (offset_hours * 3600 + offset_minutes * 60) * (-1 if match[9] == "-" else 1)
    seconds = days * 86400 + hour * 3600 + minute * 60 + second - offset
    # A fraction has any number of digits. The reader of a time in JavaScript keeps 3 of them.
    fraction = int(((match[7] or "") + "000")[:3])
    return seconds * 1000 + fraction


def run_tags(event: RunStarted | HistoryStart) -> list[Entry]:
    tags: list[Entry] = [
        {"key": "trialkit.eval", "value": event["evalName"]},
        {"key": "trialkit.run_id", "value": event["runId"]},
        {"key": "trialkit.dataset.hash", "value": event["dataset"]["hash"]},
    ]
    if (config_hash := event.get("configHash")) is not None:
        tags.append({"key": "trialkit.config_hash", "value": config_hash})
    for key, value in javascript_items(event["labels"]):
        label = _dimension_segment(key, _LABEL_ROOM)
        tags.append({"key": f"trialkit.label.{label}", "value": value})
    policy = event["policy"]
    if policy["earlyStop"] and policy["trials"] > 1:
        tags.extend(
            [
                {"key": "trialkit.trials.sampling", "value": "adaptive"},
                {
                    "key": "trialkit.trials.interval",
                    "value": (
                        "inappropriate for adaptive sampling; "
                        "descriptive observed-trial fraction only"
                    ),
                },
            ]
        )
    return tags


def run_params(event: RunStarted | HistoryStart) -> list[Entry]:
    policy = event["policy"]
    verdict = policy["verdict"]
    return [
        {"key": "dataset.id", "value": event["dataset"]["id"]},
        {"key": "policy.trials", "value": js_number(policy["trials"])},
        {
            "key": "policy.verdict",
            "value": verdict
            if isinstance(verdict, str)
            else f"atLeast:{js_number(verdict['atLeast'])}",
        },
        {"key": "policy.earlyStop", "value": _flag(value=policy["earlyStop"])},
        {"key": "policy.errorRetries", "value": js_number(policy["errorRetries"])},
        {"key": "library.name", "value": event["library"]["name"]},
        {"key": "library.version", "value": event["library"]["version"]},
    ]


def completion_tags(event: RunCompleted | HistoryEnd) -> list[Entry]:
    """The tags of the end of the run. `stopped_by` is there only when the run stopped early."""
    summary = event["summary"]
    tags: list[Entry] = [{"key": "trialkit.ok", "value": _flag(value=summary["ok"])}]
    stopped_by = summary.get("stoppedBy")
    if stopped_by is not None:
        tags.append({"key": "trialkit.stopped_by", "value": stopped_by})
    return tags


def _flag(*, value: bool) -> str:
    """`true` or `false`, as `String(value)` of JavaScript gives."""
    return "true" if value else "false"


def judge_of(score: ScoreEvent) -> dict[str, str] | None:
    """The `data.judge` fields of a score that are text, or `None` when `data.judge` is no object.

    A judge that has no field of text gives an empty dict: the score is still from a judge.
    """
    data = score.get("data")
    judge = data.get("judge") if is_plain_object(data) else None
    if not is_plain_object(judge):
        return None
    return {field: value for field in _JUDGE_FIELDS if isinstance(value := judge.get(field), str)}


def judge_params(judges: Mapping[str, Mapping[str, str]]) -> list[Entry]:
    """One param per judge field, so that runs with another template, prompt or model show it."""
    params: list[Entry] = []
    for name, judge in judges.items():
        segment = _dimension_segment(name, _JUDGE_ROOM)
        params.extend(
            {"key": f"judge.{segment}.{field}", "value": value} for field, value in judge.items()
        )
    return params


def run_metrics(tally: RateTally, event: RunCompleted | HistoryEnd) -> list[Metric]:
    """The metrics of a run:

    - `cases.<outcome>` and `checks.<outcome>`: the counts of the run summary.
    - `tokens.input` and `tokens.output`.
    - `cases.pass_rate` and `trials.pass_rate`, each with its 95% Wilson bounds (`.low` and
      `.high`). They count the cases that ended in `pass` or `fail`, as `rate()` of
      `trialkit.core` does, and the trials of those cases.
    - The same rate metrics for each case tag, under `tag.<tag>.`.

    A rate over no case, or over no trial, is left out.
    """
    summary = event["summary"]
    stamp = millis(event["time"])
    # The event schema leaves `usage` and its two counts optional, so another writer may omit them.
    usage = summary.get("usage") or {}
    values: list[tuple[str, Any]] = [
        *_counts("cases", summary["cases"], CASE_OUTCOMES),
        *_counts("checks", summary["checks"], CHECK_OUTCOMES),
        ("tokens.input", usage.get("inputTokens")),
        ("tokens.output", usage.get("outputTokens")),
        ("tokens.cached", usage.get("cachedInputTokens")),
        ("tokens.reasoning", usage.get("reasoningTokens")),
        ("cost", usage.get("cost")),
        *_rates("", tally.total),
    ]
    taken: set[str] = set()
    for tag, group in sorted(tally.groups.items(), key=lambda item: utf16_order(item[0])):
        segment = key_segment(tag, _TAG_ROOM, taken)
        values.extend(_rates(f"tag.{segment}.", group))
    return [
        {"key": key, "value": value, "timestamp": stamp, "step": 0}
        for key, value in values
        if _is_finite(value)
    ]


def _is_finite(value: object) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and math.isfinite(value)


def _counts(
    prefix: str, record: Mapping[str, float], allowed: tuple[str, ...]
) -> list[tuple[str, float]]:
    return [(f"{prefix}.{key}", count) for key, count in record.items() if key in allowed]


def _rates(prefix: str, rates: PassRateCounts) -> list[tuple[str, float]]:
    """The pass rate of the cases and the pass rate of their trials, each with its bounds."""
    return [
        *_rate(f"{prefix}cases", rates.case_passes, rates.case_n),
        *_rate(f"{prefix}trials", rates.trial_passes, rates.trial_n),
    ]


def _rate(name: str, passes: int, n: int) -> list[tuple[str, float]]:
    if n == 0:
        return []
    interval = wilson(passes, n)
    return [
        (f"{name}.pass_rate", passes / n),
        (f"{name}.pass_rate.low", interval.low),
        (f"{name}.pass_rate.high", interval.high),
    ]


_ASSESSMENT_TIME_PART = re.compile(r"[tz]|(\.[0-9]{9})[0-9]+")


def _assessment_time(time: str) -> str:
    """Protobuf uses uppercase separators and at most nanosecond precision."""
    return _ASSESSMENT_TIME_PART.sub(lambda part: part[1] or part[0].upper(), time)


def assessments_of(
    trial: TrialCompleted | HistoryTrial, trace_id: str, mlflow_run_id: str, source: str
) -> list[PendingAssessment]:
    """The assessments of a trial that has a trace: one feedback for each score.

    A trial that ended in `error` has no score. It gets one feedback that holds the error and no
    value. `source` is who made that feedback: the library that ran the eval, as `<name>@<version>`.
    """
    metadata = {
        _SOURCE_RUN: mlflow_run_id,
        "trialkit.run_id": trial["runId"],
        "trialkit.case_id": trial["caseId"],
        "trialkit.trial": js_number(trial["trial"]),
    }
    stamp = _assessment_time(trial["time"])
    common = {"trace_id": trace_id, "create_time": stamp, "last_update_time": stamp}

    if trial["outcome"] == "error":
        assessment: dict[str, Any] = {
            "assessment_name": _ERROR_ASSESSMENT,
            **common,
            "source": {"source_type": "CODE", "source_id": source},
            "feedback": {"value": None, "error": _assessment_error(trial.get("error"))},
            "metadata": metadata,
        }
        return [PendingAssessment(trace_id, {"assessment": assessment})]

    assessments = []
    for score in trial["scores"]:
        assessment = {
            "assessment_name": score["name"],
            **common,
            "source": {
                "source_type": "CODE" if judge_of(score) is None else "LLM_JUDGE",
                "source_id": f"{score['name']}@{score['version']}",
            },
            "feedback": {"value": score["value"]},
        }
        reason = score.get("reason")
        if reason is not None:
            assessment["rationale"] = reason
        assessment["metadata"] = {**metadata, "trialkit.pass": _flag(value=score["pass"])}
        assessments.append(PendingAssessment(trace_id, {"assessment": assessment}))
    return assessments


def _assessment_error(error: ErrorEvent | HistoryError | None) -> dict[str, str]:
    if error is None:
        return {"error_code": "Error", "error_message": "the trial ended in error"}
    result = {"error_code": error["name"], "error_message": error["message"]}
    stack = error.get("stack")
    if stack is not None:
        result["stack_trace"] = _cut(stack, _MAX_STACK)
    return result
