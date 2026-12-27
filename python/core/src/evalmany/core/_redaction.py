"""Run redaction: the `redact` hook, the checks of what it returns, and `omit_passing_outputs`.

Core calls the hook once for each record of evidence, before any reporter or runner diagnostic
sees it, and keeps the original values for tasks, scorers and set checks. A hook that raises or
returns invalid data does not stop the run: the affected record gets a marker, and the run gets
`summary.error`. The contract is `spec/redaction.md`; `redaction.ts` is the TypeScript twin.
"""

from __future__ import annotations

import inspect
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from typing import Any, Literal, NoReturn, cast

from evalmany.core._context import RUN_ATTACHMENT
from evalmany.core._errors import InfrastructureError, is_infrastructure_error, is_misuse, misuse
from evalmany.core._jsontext import (
    describe_value,
    js_number,
    json_text,
    plain_scalar,
    snapshot_json,
    whole_number,
)
from evalmany.core._logs import LOG_ATTACHMENT, is_log_entry
from evalmany.core._results import Attachment, ErrorInfo, Score, TrialResult
from evalmany.core._spans import validated_span_list
from evalmany.core._util import _discard_awaitable

__all__ = ["REDACTION_MARKER", "Redact", "RedactionRecord", "omit_passing_outputs"]

# The data of one record: the fields that the hook can replace, plus read-only context.
RedactionRecord = dict[str, Any]
# A synchronous function that gets a detached copy of one record and returns its replacement.
Redact = Callable[[RedactionRecord], RedactionRecord]

REDACTION_MARKER = "[redaction failed]"
_OMITTED_OUTPUT = "[output omitted]"

# The fields that the hook can replace in each record type.
_FIELDS: Mapping[str, tuple[str, ...]] = {
    "RunStarted": ("labels", "config"),
    "AttachmentAdded": ("value",),
    "TrialCompleted": ("scores", "spans", "metrics", "error", "traceId"),
    "CaseCompleted": ("reason",),
    "CheckCompleted": ("reason", "data"),
    "Diagnostic": ("error",),
}
# Case data that the hook can read and core never records.
_CONTEXT = ("expected", "metadata")
_SCORE_KEYS = frozenset({"name", "version", "value", "pass", "reason", "data"})
_ERROR_KEYS = frozenset({"name", "message", "stack", "cause"})
_MISSING: Any = object()


class RunRedaction:
    """Applies the `redact` hook of one run and remembers whether a record had to be replaced."""

    def __init__(self, redact: Redact) -> None:
        self._redact = redact
        self.failed = False

    def record(
        self,
        event: Mapping[str, Any],
        *,
        outcome: str | None = None,
        context: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """The event with the evidence that the hook returned, or markers when the hook failed.

        `outcome` is the context of an attachment: the outcome of its trial, or `skip`. `context`
        is the read-only `expected` and `metadata` of a case.
        """
        fields = _FIELDS[event["type"]]
        try:
            hints = _hints(event, outcome)
            record = _plain(
                {
                    "type": event["type"],
                    **hints,
                    **{key: event[key] for key in fields if key in event},
                }
            )
            if context:
                record.update(_plain(context))
            changed = _replacement(self._redact(record), has_context=bool(context))
            if changed.get("type") != event["type"] or any(
                key not in changed or changed[key] != value for key, value in hints.items()
            ):
                _invalid()
            if set(changed) - {"type", *hints, *fields}:
                _invalid()
            _validate(event, changed)
            return _apply(event, fields, changed)
        except (KeyboardInterrupt, SystemExit):
            raise
        except BaseException:
            self.failed = True
            return _apply(event, fields, _markers(event))


def _hints(event: Mapping[str, Any], outcome: str | None) -> dict[str, Any]:
    """The fields that the hook gets to read and cannot change."""
    if event["type"] == "AttachmentAdded":
        return {"name": event["name"], **({} if outcome is None else {"outcome": outcome})}
    if event["type"] == "TrialCompleted":
        return {"outcome": event["outcome"]}
    return {}


def _apply(
    event: Mapping[str, Any], fields: Sequence[str], changed: Mapping[str, Any]
) -> dict[str, Any]:
    """The event with `fields` taken from `changed`. A field that `changed` lacks is removed."""
    result = dict(event)
    for key in fields:
        if key in changed:
            result[key] = changed[key]
        else:
            result.pop(key, None)
    return result


def _plain(value: Any) -> Any:
    """A detached copy made of dicts, lists and scalars, without recursion. Tuples become lists."""
    root: list[Any] = [None]
    todo: list[tuple[Any, list[Any] | dict[Any, Any], Any]] = [(value, root, 0)]
    while todo:
        item, parent, key = todo.pop()
        if isinstance(item, dict):
            copy = dict.fromkeys(map(plain_scalar, item))
            parent[key] = copy
            todo.extend((member, copy, plain_scalar(name)) for name, member in item.items())
        elif isinstance(item, list | tuple):
            copied: list[Any] = [None] * len(item)
            parent[key] = copied
            todo.extend((member, copied, index) for index, member in enumerate(item))
        else:
            parent[key] = plain_scalar(item)
    return root[0]


def _replacement(value: object, *, has_context: bool) -> dict[str, Any]:
    """Refuse non-JSON types before taking the owned wire snapshot."""
    if has_context and type(value) is dict:
        for key in _CONTEXT:
            _plain_types(value.get(key))
        value = {key: member for key, member in value.items() if key not in _CONTEXT}
    if not _plain_types(value) or type(value) is not dict:
        return _invalid()
    return cast("dict[str, Any]", snapshot_json(value))


def _plain_types(root: object) -> bool:
    """Read built-in members only and dispose of native awaitables, even in invalid data."""
    pending = [root]
    seen: set[int] = set()
    valid = True
    while pending:
        value = pending.pop()
        if id(value) in seen:
            continue
        seen.add(id(value))
        if inspect.isawaitable(value):
            _discard_awaitable(value)
            valid = False
        if isinstance(value, dict):
            valid &= type(value) is dict
            for key in dict.keys(value):
                if type(key) is not str:
                    valid = False
                    pending.append(key)
            pending.extend(dict.values(value))
        elif isinstance(value, list):
            valid &= type(value) is list
            pending.extend(list.__iter__(value))
        elif isinstance(value, tuple):
            valid = False
            pending.extend(tuple.__iter__(value))
        elif value is not None and type(value) not in (str, int, float, bool):
            valid = False
    return valid


def _invalid() -> NoReturn:
    raise ValueError(REDACTION_MARKER)


def _validate(event: Mapping[str, Any], changed: dict[str, Any]) -> None:
    kind = event["type"]
    if kind == "RunStarted":
        _validate_run(event, changed)
    elif kind == "TrialCompleted":
        _validate_trial(event, changed)
    elif kind == "AttachmentAdded":
        if "value" not in changed:
            _invalid()
    elif kind == "Diagnostic":
        _validate_error(changed.get("error"))
    else:
        _optional_text(changed, "reason")


def _validate_run(event: Mapping[str, Any], changed: Mapping[str, Any]) -> None:
    labels = changed.get("labels")
    if (
        not isinstance(labels, dict)
        or labels.keys() != event["labels"].keys()
        or not all(isinstance(label, str) for label in labels.values())
    ):
        _invalid()
    if ("config" in event) != ("config" in changed) or (
        "config" in event and not isinstance(changed["config"], dict)
    ):
        _invalid()


def _validate_trial(event: Mapping[str, Any], changed: dict[str, Any]) -> None:
    if "spans" in changed:
        changed["spans"] = validated_span_list(changed["spans"], "redact")
    if "metrics" in changed:
        metrics = changed["metrics"]
        if not isinstance(metrics, dict) or not all(
            isinstance(value, int | float) and not isinstance(value, bool)
            for value in metrics.values()
        ):
            _invalid()
    if "error" in changed:
        _validate_error(changed["error"])
    _optional_text(changed, "traceId")
    scores = _validated_scores(event["scores"], changed.get("scores"))
    _sync_assertion_reason(event["scores"], scores)


def _optional_text(mapping: Mapping[str, Any], key: str) -> None:
    if key in mapping and not isinstance(mapping[key], str):
        _invalid()


def _validate_error(error: object) -> None:
    """The error and its causes must have a name and a message, and may have a stack."""
    value = error
    while True:
        if (
            not isinstance(value, dict)
            or not isinstance(value.get("name"), str)
            or not isinstance(value.get("message"), str)
            or set(value) - _ERROR_KEYS
        ):
            _invalid()
        _optional_text(value, "stack")
        if "cause" not in value:
            return
        value = value["cause"]


def _validated_scores(original: Sequence[Mapping[str, Any]], value: object) -> list[dict[str, Any]]:
    """The hook may change the reason and data of each score, and nothing else about the scores."""
    if not isinstance(value, list) or len(value) != len(original):
        _invalid()
    for before, score in zip(original, value, strict=True):
        if (
            not isinstance(score, dict)
            or set(score) - _SCORE_KEYS
            or score.get("name") != before["name"]
            or score.get("version") != before["version"]
            or score.get("pass") is not before["pass"]
            or isinstance(score.get("value"), bool)
            or score.get("value") != before["value"]
        ):
            _invalid()
        _optional_text(score, "reason")
    return value


def _score_text(score: Mapping[str, Any]) -> str:
    detail = score["reason"] if "reason" in score else f"value {js_number(score['value'])}"
    return f"{score['name']}: {detail}"


def _sync_assertion_reason(
    original: Sequence[Mapping[str, Any]], changed: Sequence[dict[str, Any]]
) -> None:
    """A generated `assert` reason follows the score that it quotes, unless the hook changed it."""
    if not original:
        return
    last = original[-1]
    if (
        last["name"] != "assert"
        or last["pass"]
        or "reason" not in last
        or changed[-1].get("reason") != last["reason"]
    ):
        return
    for index, score in enumerate(original[:-1]):
        if not score["pass"] and _score_text(score) == last["reason"]:
            changed[-1]["reason"] = _score_text(changed[index])
            return


def _markers(event: Mapping[str, Any]) -> dict[str, Any]:
    """The replacement of a record whose hook failed: the structure, with a marker for each text."""
    kind = event["type"]
    if kind == "RunStarted":
        return {
            "labels": dict.fromkeys(event["labels"], REDACTION_MARKER),
            **({"config": {"redaction": REDACTION_MARKER}} if "config" in event else {}),
        }
    if kind == "AttachmentAdded":
        return {"value": _attachment_marker(event)}
    if kind == "TrialCompleted":
        return {
            "scores": [{**score, **_text_markers(score)} for score in event["scores"]],
            **({"spans": _span_markers(event["spans"])} if "spans" in event else {}),
            **({"metrics": {REDACTION_MARKER: 0}} if "metrics" in event else {}),
            **({"error": _error_marker(event["error"])} if "error" in event else {}),
            **({"traceId": ""} if "traceId" in event else {}),
        }
    if kind == "Diagnostic":
        return {"error": _error_marker(event["error"])}
    return _text_markers(event)


def _text_markers(value: Mapping[str, Any]) -> dict[str, Any]:
    return {
        **({"reason": REDACTION_MARKER} if "reason" in value else {}),
        **({"data": REDACTION_MARKER} if "data" in value else {}),
    }


def _attachment_marker(event: Mapping[str, Any]) -> Any:
    name, value = event["name"], event["value"]
    if name == RUN_ATTACHMENT and isinstance(value, dict):
        return {key: REDACTION_MARKER for key in ("input", "output") if key in value}
    if name == LOG_ATTACHMENT and is_log_entry(value):
        return {
            "sequence": value["sequence"],
            "offsetMs": value["offsetMs"],
            "message": REDACTION_MARKER,
            **({"data": REDACTION_MARKER} if "data" in value else {}),
        }
    return REDACTION_MARKER


def _span_markers(spans: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Spans without their text. Each span id is replaced, and parent links follow the new ids."""
    ids: dict[str, str] = {}
    markers: list[dict[str, Any]] = []
    for index, span in enumerate(spans, start=1):
        marker = {
            key: member for key, member in span.items() if key not in ("spanId", "parentSpanId")
        }
        marker.update(name=REDACTION_MARKER, spanId=f"redacted-{index}")
        marker["attributes"] = {"redaction": REDACTION_MARKER}
        parent = ids.get(span.get("parentSpanId", _MISSING))
        if parent is not None:
            marker["parentSpanId"] = parent
        ids[span["spanId"]] = marker["spanId"]
        markers.append(marker)
    return markers


def _error_marker(error: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "name": REDACTION_MARKER,
        "message": REDACTION_MARKER,
        **({"stack": REDACTION_MARKER} if "stack" in error else {}),
        **({"cause": _error_marker(error["cause"])} if "cause" in error else {}),
    }


# --- what the run does with the recorded evidence -------------------------------------------------


def error_info(error: Mapping[str, Any]) -> ErrorInfo:
    """The `ErrorInfo` of a recorded error event."""
    cause = error.get("cause")
    return ErrorInfo(
        name=error["name"],
        message=error["message"],
        stack=error.get("stack"),
        cause=None if cause is None else error_info(cause),
    )


def classification_of(error: BaseException) -> Literal["infrastructure", "misuse"] | None:
    """The class of an error from a callback: misuse, infrastructure, or `None` for another."""
    if is_misuse(error):
        return "misuse"
    return "infrastructure" if is_infrastructure_error(error) else None


def error_from(
    info: ErrorInfo,
    classification: Literal["infrastructure", "misuse"] | None = None,
) -> BaseException:
    """Create a runner exception without retaining frames or chains."""
    text = f"{info.name}: {info.message}"
    if classification == "infrastructure":
        return InfrastructureError(text)
    if classification == "misuse":
        return misuse(TypeError(text))
    return Exception(text)


def shown_trial(
    trial: TrialResult, completed: Mapping[str, Any], attachments: Sequence[Attachment]
) -> TrialResult:
    """The trial as the recorded events show it: the original trial with the replaced evidence."""
    error = completed.get("error")
    info = None if error is None else error_info(error)
    original = trial._original_exception
    kept = None
    if original is not None and trial.error_class == "misuse":
        kind = type(original)
        safe_type = kind if kind in (TypeError, ValueError, RuntimeError) else TypeError
        kept = misuse(safe_type("" if info is None else info.message))
    return replace(
        trial,
        scores=tuple(
            Score(
                score["name"],
                score["version"],
                score["value"],
                score["pass"],
                score.get("reason"),
                score.get("data"),
            )
            for score in completed["scores"]
        ),
        metrics=completed.get("metrics"),
        error=info,
        trace_id=completed.get("traceId"),
        attachments=tuple(attachments),
        spans=tuple(completed.get("spans", ())),
        exception=None
        if trial.exception is None or info is None
        else replace(info, stack=None, cause=None),
        _original_exception=kept,
    )


# --- the policy that core ships ------------------------------------------------------------------


def omit_passing_outputs(max_chars: int | None = None) -> Redact:
    """A `redact` hook that keeps the output of a passing trial out of the recorded run.

    It replaces the output in the `run` attachment of a passing trial with `[output omitted]`.
    The output of a failing, errored or skipped trial stays: a reviewer needs it. With `max_chars`
    it also clips a longer output of those trials to its first `max_chars` characters, followed
    by `… [original length: N]`. The length counts Unicode code points, in the text of a string or
    in the compact JSON of any other value. Default: no cap.

    A custom hook can call it: `redact=lambda record: omit(scrub(record))`.
    """
    __tracebackhide__ = True
    cap = None if max_chars is None else whole_number(max_chars)
    if max_chars is not None and (cap is None or not 0 <= cap < 2**53):
        raise ValueError(
            f"max_chars must be a non-negative integer, got {describe_value(max_chars)}; "
            "omit max_chars for no cap"
        )

    def redact(record: RedactionRecord) -> RedactionRecord:
        value = record.get("value")
        if (
            record["type"] != "AttachmentAdded"
            or record["name"] != RUN_ATTACHMENT
            or not isinstance(value, dict)
            or "output" not in value
        ):
            return record
        output = value["output"]
        shown = _OMITTED_OUTPUT if record["outcome"] == "pass" else _clip(output, cap)
        return record if shown is output else {**record, "value": {**value, "output": shown}}

    return redact


def _clip(output: object, cap: int | None) -> object:
    if cap is None:
        return output
    text = output if isinstance(output, str) else json_text(output)
    return output if len(text) <= cap else f"{text[:cap]}… [original length: {len(text)}]"
