"""Select redacted trace inputs and keep outputs as separate evidence."""

from __future__ import annotations

import inspect
import json
import math
import os
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import PurePosixPath, PureWindowsPath
from typing import Any, Literal, NotRequired, TypedDict

from trialkit.cases._trace_read import Trace
from trialkit.cases._write import _create_with
from trialkit.core import EvalCase, Span, cases_from_rows
from trialkit.core.adapter import misuse
from trialkit.core.internal import case_row, validate_spans
from trialkit.core.util import canonical_json, describe_value, sha256_hex, trim_text


class TraceContent(TypedDict):
    """Data a redactor receives and returns; a skipped trace requires a nonblank reason."""

    input: Any
    output: NotRequired[Any]
    reason: NotRequired[str]
    traceId: str
    spanId: str
    start: str
    file: str
    service: NotRequired[str]
    scores: Mapping[str, float]
    spans: Sequence[Span]


class TraceWhere(TypedDict, total=False):
    error: bool
    attributes: Mapping[str, Any]
    score_below: Mapping[str, float]


class TraceEvidence(TypedDict):
    id: str
    traceId: str
    output: NotRequired[Any]
    scores: Mapping[str, float]
    spans: Sequence[Span]


@dataclass(frozen=True, slots=True)
class SkippedTrace:
    trace_id: str
    reason: str


@dataclass(slots=True)
class TraceCasesResult:
    cases: list[EvalCase[Any, Any]] = field(default_factory=list)
    evidence: list[TraceEvidence] = field(default_factory=list)
    matched: int = 0
    discarded: int = 0
    skipped: list[SkippedTrace] = field(default_factory=list)
    stopped_by: Literal["limit"] | None = None


Picker = str | Callable[[Trace], Any]
Redactor = Callable[[TraceContent], TraceContent]


class _Missing:
    """The value that a picker function returns for a trace that has no such value."""

    __slots__ = ()

    def __repr__(self) -> str:
        return "MISSING"


MISSING: Any = _Missing()


def cases_from_traces(  # noqa: PLR0913 - each keyword is a documented option
    traces: Sequence[Trace],
    *,
    redact: Redactor | None,
    where: TraceWhere | None = None,
    input: Picker = "input.value",
    output: Picker = "output.value",
    existing: Sequence[EvalCase[Any, Any]] = (),
    limit: int = 50,
) -> TraceCasesResult:
    """Select traces and redact their contents before hashing their inputs into draft cases.

    `redact` covers trace data, including skipped trace IDs and reasons. `None` keeps it.
    Review the result before committing it.
    Picker functions return `MISSING` for absence; `None` is a JSON null value.
    """
    _check_options(traces, redact, where, input, output, existing, limit)
    previous = (
        cases_from_rows(
            [case_row(row) if isinstance(row, EvalCase) else row for row in existing],
            source="existing",
        )
        if existing
        else []
    )
    inputs = {canonical_json(row.input) for row in previous}
    ids = {row.id for row in previous}
    criteria = where or {}
    ordered = sorted(
        (trace for trace in traces if _matches(trace, criteria)),
        key=lambda item: int(item.start_unix_nano),
        reverse=True,
    )
    result = TraceCasesResult(matched=len(ordered))
    for trace in ordered:
        selected, span_id = _pick(trace, input)
        reason = (
            f"no {input if isinstance(input, str) else 'input'}" if selected is MISSING else None
        )
        if reason is not None and redact is None:
            result.skipped.append(SkippedTrace(trace.trace_id, reason))
            continue
        content: TraceContent = {
            "input": None if selected is MISSING else selected,
            "spans": trace.spans,
            "traceId": trace.trace_id,
            "spanId": span_id,
            "start": trace.start,
            "file": trace.file,
            "scores": trace.scores,
        }
        service = trace.resource.get("service.name")
        if isinstance(service, str):
            content["service"] = service
        if reason is None:
            output_value, _ = _pick(trace, output)
            if output_value is not MISSING:
                content["output"] = output_value
        else:
            content["reason"] = reason
        checked = _check_content(
            content if redact is None else redact(content), skipped=reason is not None
        )
        if "reason" in checked:
            result.skipped.append(SkippedTrace(checked["traceId"], checked["reason"]))
            continue
        canonical = canonical_json(checked["input"])
        if canonical in inputs:
            result.discarded += 1
            continue
        case_id = "trace-" + sha256_hex(canonical)
        if case_id in ids:
            result.discarded += 1
            continue
        if len(result.cases) >= limit:
            result.stopped_by = "limit"
            break
        inputs.add(canonical)
        ids.add(case_id)
        _append(result, checked, case_id)
    return result


def _append(result: TraceCasesResult, content: TraceContent, case_id: str) -> None:
    metadata = {
        "trace.id": content["traceId"],
        "trace.spanId": content["spanId"],
        "trace.start": content["start"],
        "trace.file": content["file"],
    }
    if "service" in content:
        metadata["trace.service"] = content["service"]
    rows = cases_from_rows(
        [{"id": case_id, "input": content["input"], "tags": ["trace"], "metadata": metadata}],
        source="cases_from_traces",
    )
    result.cases.append(rows[0])
    evidence: TraceEvidence = {
        "id": case_id,
        "traceId": content["traceId"],
        "scores": content["scores"],
        "spans": content["spans"],
    }
    if "output" in content:
        evidence["output"] = content["output"]
    result.evidence.append(evidence)


def _check_options(  # noqa: PLR0913 - validates the public options together
    traces: object,
    redact: object,
    where: object,
    input: object,
    output: object,
    existing: object,
    limit: object,
) -> None:
    if not isinstance(traces, (list, tuple)):
        raise TypeError(f"cases_from_traces: traces must be an array, got {describe_value(traces)}")
    if redact is not None and not callable(redact):
        raise TypeError(
            f"cases_from_traces: redact must be a function or None, got {describe_value(redact)}"
        )
    if redact is not None and (
        inspect.iscoroutinefunction(redact) or inspect.iscoroutinefunction(type(redact).__call__)
    ):
        raise misuse(
            TypeError(
                "cases_from_traces: redact must be a plain function, not an async function; "
                "return the redacted content directly"
            )
        )
    for name, value in (("input", input), ("output", output)):
        if not callable(value) and not (isinstance(value, str) and value):
            raise TypeError(
                f"cases_from_traces: {name} must be a non-empty attribute name or function, "
                f"got {describe_value(value)}"
            )
    if not isinstance(existing, (list, tuple)):
        raise TypeError(
            f"cases_from_traces: existing must be an array, got {describe_value(existing)}"
        )
    if (
        isinstance(limit, bool)
        or not isinstance(limit, (int, float))
        or not math.isfinite(limit)
        or limit != int(limit)
        or not 1 <= limit <= 2**53 - 1
    ):
        raise ValueError(
            f"cases_from_traces: limit must be a positive safe integer, got {describe_value(limit)}"
        )
    _check_where(where)


def _check_where(where: object) -> None:
    if where is None:
        return
    if not isinstance(where, dict):
        raise TypeError(f"cases_from_traces: where must be an object, got {describe_value(where)}")
    unknown = set(where) - {"error", "attributes", "score_below"}
    if unknown:
        raise TypeError(
            f"cases_from_traces: where has unknown field {describe_value(sorted(unknown)[0])}"
        )
    error = where.get("error")
    if "error" in where and not isinstance(error, bool):
        raise TypeError(
            f"cases_from_traces: where.error must be a boolean, got {describe_value(error)}"
        )
    attributes = where.get("attributes")
    if "attributes" in where:
        if not isinstance(attributes, Mapping):
            raise TypeError(
                "cases_from_traces: where.attributes must be an object, "
                f"got {describe_value(attributes)}"
            )
        for name, value in attributes.items():
            if not isinstance(name, str):
                raise TypeError("cases_from_traces: where.attributes keys must be strings")
            canonical_json(value)
    scores = where.get("score_below")
    if "score_below" in where:
        if not isinstance(scores, Mapping):
            raise TypeError(
                "cases_from_traces: where.score_below must be an object, "
                f"got {describe_value(scores)}"
            )
        for name, value in scores.items():
            if (
                not isinstance(name, str)
                or not name
                or isinstance(value, bool)
                or not isinstance(value, (int, float))
                or not math.isfinite(value)
            ):
                raise TypeError(
                    f"cases_from_traces: where.score_below.{name} must be finite, "
                    f"got {describe_value(value)}"
                )


def _matches(trace: Trace, where: TraceWhere) -> bool:
    if where.get("error") and not any(span["status"] == "error" for span in trace.spans):
        return False
    for name, value in where.get("attributes", {}).items():
        expected = canonical_json(value)
        candidates = [trace.resource, *(span["attributes"] for span in trace.spans)]
        if not any(
            name in attrs and canonical_json(attrs[name]) == expected for attrs in candidates
        ):
            return False
    for name, threshold in where.get("score_below", {}).items():
        score = trace.scores.get(name)
        if score is None or not _finite_score(score) or score >= threshold:
            return False
    return True


def _pick(trace: Trace, picker: Picker) -> tuple[Any, str]:
    if callable(picker):
        return picker(trace), trace.root_span_id
    by_id = {span["spanId"]: span for span in trace.spans}
    for span_id in trace.record_order:
        span = by_id.get(span_id)
        if span is not None and picker in span["attributes"]:
            return span["attributes"][picker], span_id
    return MISSING, trace.root_span_id


def _check_content(value: object, *, skipped: bool) -> TraceContent:
    if inspect.isawaitable(value):
        if inspect.iscoroutine(value):
            value.close()
        raise misuse(
            TypeError(
                "cases_from_traces: redact must return a plain value, not an awaitable; "
                "return the redacted content directly"
            )
        )
    if type(value) is not dict:
        raise misuse(
            TypeError(
                f"cases_from_traces: redact must return an object, got {type(value).__name__}"
            )
        )
    # Copy only after checking keys: a dict lookup can call a subclass key's equality method.
    if any(type(key) is not str for key in value):
        raise misuse(TypeError("cases_from_traces: redact keys must be built-in strings"))
    value = value.copy()
    if "input" not in value:
        raise misuse(TypeError("cases_from_traces: redact.input is required"))
    raw_input = value["input"]
    input_text = _checked_json(raw_input, "input", [{"input": raw_input}])
    input_snapshot = json.loads(input_text)[0]["input"]
    has_output = "output" in value
    spans = _checked_spans(value.get("spans"))
    result: TraceContent = {
        "input": input_snapshot,
        "spans": spans,
        "traceId": _checked_text(value.get("traceId"), "traceId"),
        "spanId": _checked_text(value.get("spanId"), "spanId"),
        "start": _checked_text(value.get("start"), "start"),
        "file": _checked_text(value.get("file"), "file"),
        "scores": _checked_scores(value.get("scores")),
    }
    file = result["file"]
    if (
        file in (".", "..")
        or PurePosixPath(file).name != file
        or PureWindowsPath(file).name != file
    ):
        raise misuse(
            TypeError(
                f"cases_from_traces: redact.file must be a base name, "
                f"got {type(file).__name__}; remove directories"
            )
        )
    if "service" in value:
        result["service"] = _checked_text(value["service"], "service")
    if has_output:
        output = value["output"]
        result["output"] = json.loads(_checked_json(output, "output", {"output": output}))["output"]
    if skipped:
        result["reason"] = _checked_text(value.get("reason"), "reason")
    return result


def _checked_spans(value: object) -> tuple[Span, ...]:
    try:
        spans = validate_spans(value, "cases_from_traces: redact.spans")
        _checked_json(spans, "spans", {"spans": spans})
        return spans
    except Exception:
        raise misuse(
            TypeError(
                "cases_from_traces: redact.spans must be an array of valid spans, "
                f"got {type(value).__name__}"
            )
        ) from None


def _checked_text(value: object, name: str) -> str:
    if type(value) is not str or not trim_text(value):
        raise misuse(
            TypeError(
                f"cases_from_traces: redact.{name} must be a nonblank string, "
                f"got {type(value).__name__}"
            )
        )
    _checked_json(value, name)
    return value


def _checked_scores(value: object) -> dict[str, float]:
    try:
        if not isinstance(value, Mapping):
            raise TypeError
        result: dict[str, float] = {}
        for name, score in value.items():
            if type(name) is not str or not trim_text(name) or not _finite_score(score):
                raise ValueError
            result[name] = score
    except Exception:
        raise misuse(
            TypeError(
                "cases_from_traces: redact.scores must have nonblank names and finite numbers, "
                f"got {type(value).__name__}"
            )
        ) from None
    _checked_json(result, "scores")
    return result


def _finite_score(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _checked_json(value: object, name: str, envelope: object = MISSING) -> str:
    try:
        return canonical_json(value if envelope is MISSING else envelope)
    except Exception:
        raise misuse(
            TypeError(
                f"cases_from_traces: redact.{name} must be JSON, got {type(value).__name__}; "
                "remove non-JSON values"
            )
        ) from None


def write_trace_evidence(path: str | os.PathLike[str], evidence: Sequence[TraceEvidence]) -> None:
    """Write redacted evidence as canonical JSON Lines to a new file."""
    file = os.fspath(path) if isinstance(path, os.PathLike) else path
    if not isinstance(file, str) or not file:
        raise TypeError(
            f"write_trace_evidence: path must be a non-empty string, got {describe_value(file)}"
        )
    if not isinstance(evidence, (list, tuple)):
        raise TypeError(
            f"write_trace_evidence: evidence must be an array, got {describe_value(evidence)}"
        )
    text = "".join(f"{canonical_json(row)}\n" for row in evidence)
    _create_with(file, text, "write_trace_evidence")
