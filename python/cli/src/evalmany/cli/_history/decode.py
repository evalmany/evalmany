"""The fields of the events that the reports use, checked as the TypeScript command line checks them
(`read/decode.ts`): the same fields, in the same order, with the same messages.

`decode_event` raises `InvalidEvent` for the first field that is not valid. The reader
(`read_runs`) has checked `type`, `runId` and `schemaVersion` before.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Iterator, Mapping
from dataclasses import dataclass
from typing import Any, Literal

from evalmany.cli._history.sample import InvalidSample, recorded_sample
from evalmany.cli._history.types import CASE_OUTCOMES, RecordedError, RunPolicy, SampleRecord
from evalmany.cli._model._counts import UnsafeCountError, add_counts, safe_count
from evalmany.core import FileRuns, ReadEvent, read_runs
from evalmany.core.internal import json_text, parse_time
from evalmany.core.util import canonical_json, is_plain_object

JUDGE_FIELDS = (
    "template",
    "model",
    "promptHash",
    "settingsHash",
    "promptSource",
    "replyModel",
)

CHECK_OUTCOMES = ("pass", "fail", "error", "skip")
_TRIAL_OUTCOMES = ("pass", "fail", "error")
_MISSING: Any = object()
_BAD: Any = object()


class InvalidEvent(Exception):
    """A line that is JSON, but not a valid event."""


@dataclass(frozen=True, slots=True)
class DecodedUsage:
    input: int
    output: int
    cached: int | None = None
    reasoning: int | None = None
    cost: float | None = None


@dataclass(frozen=True, slots=True)
class TrialScore:
    name: str
    version: str
    value: float
    passed: bool
    # The strings of `data.judge`, by field name.
    judge: dict[str, str]
    label: str | None = None
    order_consistent: bool | None = None
    reason: str | None = None


@dataclass(frozen=True, slots=True)
class StartedEvent:
    run_id: str
    time: str
    eval_name: str
    dataset: dict[str, Any]
    policy: RunPolicy
    labels: dict[str, str]
    config: dict[str, Any] | None
    config_hash: str | None
    sample: SampleRecord | None = None


@dataclass(frozen=True, slots=True)
class TrialEvent:
    case_id: str
    trial: int
    outcome: str
    duration_ms: float
    usage: DecodedUsage | None
    scorer_usage: DecodedUsage | None
    metrics: dict[str, float] | None
    scores: list[TrialScore]
    error_detail: RecordedError | None = None
    error: str | None = None


@dataclass(frozen=True, slots=True)
class CaseStartedEvent:
    case_id: str
    tags: list[str]


@dataclass(frozen=True, slots=True)
class CaseCompletedEvent:
    record: dict[str, Any]


@dataclass(frozen=True, slots=True)
class CheckCompletedEvent:
    record: dict[str, Any]


@dataclass(frozen=True, slots=True)
class CompletedEvent:
    ok: bool
    usage: DecodedUsage | None
    scorer_usage: DecodedUsage | None
    stopped_by: str | None
    # The class of `summary.error`: the run itself failed, as a redaction hook can make it.
    error_class: Literal["infrastructure", "misuse"] | None
    summary: Mapping[str, object]


DecodedEvent = (
    StartedEvent
    | TrialEvent
    | CaseStartedEvent
    | CaseCompletedEvent
    | CheckCompletedEvent
    | CompletedEvent
)


def decode_event(event: Mapping[str, object]) -> DecodedEvent | None:
    """Checks the fields that the reports use. Returns `None` for the types that they do not use,
    also for a type that a later schema version adds. Raises `InvalidEvent`."""
    kind = event["type"]
    sample = _sample_of(event) if kind == "RunStarted" else None
    try:
        if "time" in event:
            _field(event, "time", _time)
        if kind == "RunStarted":
            return _run_started(event, sample)
        if kind == "TrialCompleted":
            return _trial_completed(event)
        if kind == "CaseStarted":
            return CaseStartedEvent(
                _field(event, "caseId", _string), _field(event, "tags", _string_array)
            )
        if kind == "CaseCompleted":
            return CaseCompletedEvent(_case_record(event))
        if kind == "CheckCompleted":
            return CheckCompletedEvent(_check_record(event))
        return _run_completed(event) if kind == "RunCompleted" else None
    except InvalidEvent as error:
        raise InvalidEvent(f"{kind}: {error}") from None


def projected_files(
    paths: list[str],
    *,
    attachments: list[str] | None = None,
    run_ids: list[str] | None = None,
    attachment_names_for_case: str | None = None,
    reject_invalid_sample: bool = False,
) -> Iterator[tuple[FileRuns, dict[int, DecodedEvent]]]:
    """The reader decides what survives; consume projections only for the events it yields.

    A run with an invalid sample is a problem of its file. With `reject_invalid_sample`, it raises
    `InvalidSample` instead, for a comparison that must not use an older run in its place.
    """
    projected: dict[int, DecodedEvent] = {}

    def check(event: ReadEvent) -> str | None:
        try:
            decoded = decode_event(event)
        except InvalidEvent as error:
            return str(error)
        except InvalidSample as error:
            if reject_invalid_sample:
                raise
            return str(error)
        identity = id(event)
        if decoded is None:
            # A lifecycle rejection can free an earlier event before this line reuses its id.
            projected.pop(identity, None)
        else:
            projected[identity] = decoded
        return None

    for file in read_runs(
        paths,
        attachments=attachments,
        run_ids=run_ids,
        check=check,
        attachment_names_for_case=attachment_names_for_case,
    ):
        yield file, projected
        projected.clear()


def _sample_of(event: Mapping[str, object]) -> SampleRecord | None:
    if "sample" not in event:
        return None
    dataset = event.get("dataset")
    size = dataset.get("size") if is_plain_object(dataset) else None
    return recorded_sample(event["sample"], size, str(event["runId"]))


def _run_started(event: Mapping[str, object], sample: SampleRecord | None) -> StartedEvent:
    dataset = _object(event.get("dataset", _MISSING), "dataset")
    config = _optional_config(event.get("config", _MISSING))
    config_hash = _optional_hash(event, "configHash")
    time = _field(event, "time", _time)
    eval_name = _field(event, "evalName", _string)
    dataset_ref = {
        "id": _field(dataset, "id", _string, "dataset.id"),
        "hash": _field(dataset, "hash", _string, "dataset.hash"),
        "size": _field(dataset, "size", _count, "dataset.size"),
    }
    return StartedEvent(
        run_id=_field(event, "runId", _string),
        time=time,
        eval_name=eval_name,
        dataset=dataset_ref,
        policy=_policy(event.get("policy", _MISSING)),
        labels=_labels(event.get("labels", _MISSING)),
        config=config,
        config_hash=config_hash,
        sample=sample,
    )


def _policy(value: Any) -> RunPolicy:
    fields = _object(value, "policy")
    return {
        "trials": _field(fields, "trials", _positive_count, "policy.trials"),
        "verdict": _verdict(fields.get("verdict", _MISSING)),
        "earlyStop": _field(fields, "earlyStop", _boolean, "policy.earlyStop"),
        "errorRetries": _field(fields, "errorRetries", _count, "policy.errorRetries"),
    }


def _verdict(value: Any) -> Any:
    if isinstance(value, str) and value in ("all", "majority"):
        return value
    fields = _object(value, "policy.verdict")
    return {"atLeast": _field(fields, "atLeast", _positive_count, "policy.verdict.atLeast")}


def _labels(value: Any) -> dict[str, str]:
    fields = _object(value, "labels")
    for name, text in fields.items():
        if not isinstance(text, str):
            raise InvalidEvent(f"invalid label {json_text(name)}")
    return dict(fields)


def _optional_config(value: Any) -> dict[str, Any] | None:
    """The `config` of a run, when it has one: a JSON object that follows the rules of canonical
    JSON, as the writer checks them. So the reports can compare and show each value of it."""
    if value is _MISSING:
        return None
    config = _object(value, "config")
    try:
        canonical_json(config)
    except TypeError as error:
        reason = str(error).removeprefix("canonical_json: ")
        raise InvalidEvent(f"invalid config: canonicalJson: {reason}") from None
    return dict(config)


def _trial_completed(event: Mapping[str, object]) -> TrialEvent:
    error = _trial_error(event.get("error", _MISSING))
    usage_by = event.get("usageBy", _MISSING)
    by = None if usage_by is _MISSING else _object(usage_by, "usageBy")
    metrics = event.get("metrics", _MISSING)
    recorded = {} if metrics is _MISSING else _object(metrics, "metrics")
    if any(not _is_number(value) or not math.isfinite(value) for value in recorded.values()):
        raise InvalidEvent("invalid metrics")
    case_id = _field(event, "caseId", _string)
    trial = _field(event, "trial", _positive_count)
    outcome = _field(event, "outcome", _trial_outcome)
    duration = _field(event, "durationMs", _duration)
    usage = _usage(event.get("usage", _MISSING))
    scorer_usage = None if by is None else _usage(by.get("scorers", _MISSING))
    scores = [_trial_score(item) for item in _field(event, "scores", _array)]
    return TrialEvent(
        case_id=case_id,
        trial=trial,
        outcome=outcome,
        duration_ms=duration,
        usage=usage,
        scorer_usage=scorer_usage,
        metrics=None if metrics is _MISSING else dict(recorded),
        scores=scores,
        error_detail=_error_detail(event),
        error=error,
    )


def _trial_score(item: Any) -> TrialScore:
    score = _object(item, "score")
    reason = _optional_text(score, "reason", "score reason")
    data = score.get("data", _MISSING)
    name = _field(score, "name", _string, "score name")
    version = _field(score, "version", _string, "score version")
    judge = _judge_fields(data)
    template = judge.get("template")
    preference = version.startswith("preference@") or (
        template is not None and template.startswith("preference@")
    )
    fields = data if preference and is_plain_object(data) else {}
    label = fields.get("label")
    order_consistent = fields.get("orderConsistent")
    return TrialScore(
        name=name,
        version=version,
        value=_field(score, "value", _unit, "score value"),
        passed=_field(score, "pass", _boolean, "score pass"),
        judge=judge,
        label=label if isinstance(label, str) else None,
        order_consistent=order_consistent if isinstance(order_consistent, bool) else None,
        reason=reason,
    )


def _trial_error(value: Any) -> str | None:
    """`<name>: <message>` of the `error` of a trial, as core words the reason of a case."""
    if value is _MISSING:
        return None
    error = _object(value, "error")
    name = _field(error, "name", _string, "error.name")
    return f"{name}: {_field(error, 'message', _string, 'error.message')}"


def _recorded_error_class(event: Mapping[str, Any]) -> Literal["infrastructure", "misuse"] | None:
    if "errorClass" not in event:
        return None
    value = event["errorClass"]
    if value == "infrastructure":
        return "infrastructure"
    if value == "misuse":
        return "misuse"
    raise InvalidEvent("invalid errorClass")


def _error_detail(event: Mapping[str, Any]) -> RecordedError | None:
    classification = _recorded_error_class(event)
    if event.get("outcome") != "error":
        return None
    detail: RecordedError = {}
    if classification == "infrastructure" or classification == "misuse":
        detail["errorClass"] = classification
    error = event.get("error")
    if isinstance(error, dict) and isinstance(error.get("message"), str):
        detail["message"] = error["message"]
    return detail


def _judge_fields(data: Any) -> dict[str, str]:
    """The strings of `data.judge`. Free-form fields of other types are ignored.

    A record with a template and no prompt source predates that field: its prompt is built-in.
    """
    fields: dict[str, str] = {}
    if not is_plain_object(data):
        return fields
    judge = data.get("judge")
    if not is_plain_object(judge):
        return fields
    for name in JUDGE_FIELDS:
        value = judge.get(name)
        if isinstance(value, str):
            fields[name] = value
    if "template" in fields:
        fields.setdefault("promptSource", "built-in")
    return fields


def _usage(value: Any) -> DecodedUsage | None:
    if value is _MISSING:
        return None
    fields = _object(value, "usage")
    input_tokens = fields.get("inputTokens")
    output_tokens = fields.get("outputTokens")
    cached = fields.get("cachedInputTokens", _MISSING)
    reasoning = fields.get("reasoningTokens", _MISSING)
    cost = fields.get("cost", _MISSING)
    tokens_in = _count(0 if input_tokens is None else input_tokens)
    tokens_out = _count(0 if output_tokens is None else output_tokens)
    if (
        tokens_in is _BAD
        or tokens_out is _BAD
        or (cached is not _MISSING and _count(cached) is _BAD)
        or (reasoning is not _MISSING and _count(reasoning) is _BAD)
        or (cost is not _MISSING and _duration(cost) is _BAD)
    ):
        raise InvalidEvent("invalid usage")
    return DecodedUsage(
        input=tokens_in,
        output=tokens_out,
        cached=None if cached is _MISSING else _count(cached),
        reasoning=None if reasoning is _MISSING else _count(reasoning),
        cost=None if cost is _MISSING else cost,
    )


def _case_record(event: Mapping[str, object]) -> dict[str, Any]:
    reason = _optional_text(event, "reason")
    input_hash = _optional_hash(event, "inputHash")
    record: dict[str, Any] = {
        "caseId": _field(event, "caseId", _string),
        "outcome": _field(event, "outcome", _case_outcome),
        "passes": _field(event, "passes", _count),
        "failures": _field(event, "failures", _count),
        "errors": _field(event, "errors", _count),
    }
    if reason is not None:
        record["reason"] = reason
    if input_hash is not None:
        record["inputHash"] = input_hash
    target = _test_target(event.get("test"))
    if target is not None:
        record["test"] = target
    if "tags" in event:
        record["tags"] = _field(event, "tags", _string_array)
    _check_case_total(record["passes"], record["failures"], record["errors"])
    return record


def _test_target(value: object) -> dict[str, Any] | None:
    if not isinstance(value, dict) or value.get("runner") not in (
        "vitest",
        "jest",
        "node-test",
        "pytest",
    ):
        return None
    file, name = value.get("file"), value.get("name")
    if not (isinstance(file, str) and file and isinstance(name, str) and name):
        return None
    target = {"runner": value["runner"], "file": file, "name": name}
    ancestors = value.get("ancestors")
    if isinstance(ancestors, list) and all(isinstance(part, str) for part in ancestors):
        target["ancestors"] = ancestors
    if isinstance(value.get("exact"), bool):
        target["exact"] = value["exact"]
    matches = value.get("selectorMatches")
    if safe_count(matches) and matches > 0:
        target["selectorMatches"] = int(matches)
    return target


def _check_case_total(*counts: int) -> None:
    """The reports add the counts of a case, so the sum must be exact as well."""
    try:
        add_counts("case counts", *counts)
    except UnsafeCountError:
        raise InvalidEvent("invalid counts") from None


def _check_record(event: Mapping[str, object]) -> dict[str, Any]:
    reason = _optional_text(event, "reason")
    record: dict[str, Any] = {
        "name": _field(event, "name", _string),
        "outcome": _field(event, "outcome", _check_outcome),
    }
    if reason is not None:
        record["reason"] = reason
    classification = _recorded_error_class(event)
    if classification is not None:
        record["errorClass"] = classification
    return record


def _optional_text(json: Mapping[str, Any], name: str, path: str | None = None) -> str | None:
    """The text of a field that may be absent. A value that is not a string is not valid."""
    value = json.get(name, _MISSING)
    if value is _MISSING:
        return None
    if not isinstance(value, str):
        raise InvalidEvent(f"invalid {path or name}")
    return value


def _optional_hash(json: Mapping[str, Any], name: str) -> str | None:
    """The text of a hash field that may be absent. A hash in another form from a later writer still
    compares by equality, so any non-empty text goes."""
    value = json.get(name, _MISSING)
    if value is _MISSING:
        return None
    if not isinstance(value, str) or value == "":
        raise InvalidEvent(f"invalid {name}")
    return value


def _run_completed(event: Mapping[str, object]) -> CompletedEvent:
    summary = _object(event.get("summary", _MISSING), "summary")
    ok = _field(summary, "ok", _boolean, "summary.ok")
    stopped_by = summary.get("stoppedBy", _MISSING)
    if stopped_by is not _MISSING and not (isinstance(stopped_by, str) and stopped_by != ""):
        raise InvalidEvent("invalid summary.stoppedBy")
    run_error = summary.get("error", _MISSING)
    usage_by = summary.get("usageBy", _MISSING)
    by = None if usage_by is _MISSING else _object(usage_by, "summary.usageBy")
    summary_usage = summary.get("usage", _MISSING)
    usage = None if summary_usage is _MISSING else _usage(summary_usage)
    scorer_usage = None if by is None else _usage(by.get("scorers", _MISSING))
    return CompletedEvent(
        ok=ok,
        usage=usage,
        scorer_usage=scorer_usage,
        stopped_by=None if stopped_by is _MISSING else stopped_by,
        error_class=None if run_error is _MISSING else _run_error_class(run_error),
        summary=summary,
    )


def _run_error_class(value: object) -> Literal["infrastructure", "misuse"]:
    error = _object(value, "summary.error")
    classification = _recorded_error_class(error)
    if classification is None or not isinstance(error.get("message"), str):
        raise InvalidEvent("invalid summary.error")
    return classification


def _field(
    json: Mapping[str, Any], name: str, parse: Callable[[Any], Any], path: str | None = None
) -> Any:
    """The value of a field, as `parse` reads it. A field that is absent or that `parse` refuses
    raises `InvalidEvent`."""
    value = parse(json.get(name, _BAD))
    if value is _BAD:
        raise InvalidEvent(f"invalid {path or name}")
    return value


def _object(value: Any, path: str) -> Mapping[str, Any]:
    if not is_plain_object(value):
        raise InvalidEvent(f"invalid {path}: not an object")
    return value


def _is_number(value: Any) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool)


def _string(value: Any) -> Any:
    return value if isinstance(value, str) else _BAD


def _time(value: Any) -> Any:
    return value if isinstance(value, str) and parse_time(value) is not None else _BAD


def _count(value: Any) -> Any:
    return int(value) if safe_count(value) else _BAD


def _positive_count(value: Any) -> Any:
    return int(value) if safe_count(value) and value >= 1 else _BAD


def _boolean(value: Any) -> Any:
    return value if isinstance(value, bool) else _BAD


def _duration(value: Any) -> Any:
    ok = _is_number(value) and math.isfinite(value) and value >= 0
    return value if ok else _BAD


def _unit(value: Any) -> Any:
    return value if _is_number(value) and 0 <= value <= 1 else _BAD


def _array(value: Any) -> Any:
    return value if isinstance(value, list) else _BAD


def _string_array(value: Any) -> Any:
    ok = isinstance(value, list) and all(isinstance(item, str) for item in value)
    return value if ok else _BAD


def _case_outcome(value: Any) -> Any:
    return value if isinstance(value, str) and value in CASE_OUTCOMES else _BAD


def _check_outcome(value: Any) -> Any:
    return value if isinstance(value, str) and value in CHECK_OUTCOMES else _BAD


def _trial_outcome(value: Any) -> Any:
    return value if isinstance(value, str) and value in _TRIAL_OUTCOMES else _BAD
