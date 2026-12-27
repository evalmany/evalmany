"""Read trace exports and convert their spans through the core OTel importer."""

from __future__ import annotations

import json
import math
import os
import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, NamedTuple, NoReturn, cast

from evalmany.core import Span
from evalmany.core.internal import (
    check_paths,
    discover_jsonl_files,
    nests_too_deep,
    valid_json_syntax,
)
from evalmany.core.otel import spans_of
from evalmany.core.util import describe_value, error_message

_MAX_BYTES = 128 * 1024 * 1024
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
# The first nanosecond of the year 10000. A trace starts before it, as in TypeScript.
_YEAR_10000_NS = 253_402_300_800_000_000_000


@dataclass(frozen=True, slots=True)
class Trace:
    """A trace with core spans in parent-first order and the original record order."""

    trace_id: str
    root_span_id: str
    start: str
    start_unix_nano: str
    file: str
    resource: Mapping[str, Any]
    scores: Mapping[str, float]
    spans: tuple[Span, ...]
    record_order: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class TraceProblem:
    """A line, file, or trace the reader could not use."""

    file: str
    reason: str
    line: int | None = None
    trace_id: str | None = None


@dataclass(frozen=True, slots=True)
class ReadTracesResult:
    traces: list[Trace]
    problems: list[TraceProblem]


@dataclass(slots=True)
class _Span:
    trace_id: str
    span_id: str
    parent_id: str | None
    name: str
    start: int
    end: int
    status: int
    attributes: dict[str, Any]
    resource: dict[str, Any]
    scores: dict[str, float]


@dataclass(slots=True)
class _Group:
    file: str
    spans: list[_Span] = field(default_factory=list)
    problem: TraceProblem | None = None


class _Context(NamedTuple):
    trace_id: int
    span_id: int


class _StatusCode(NamedTuple):
    value: int


class _Status(NamedTuple):
    status_code: _StatusCode


class _Readable(NamedTuple):
    name: str
    context: _Context
    parent: _Context | None
    start_time: int
    end_time: int
    status: _Status
    attributes: Mapping[str, object]


def read_traces(paths: Sequence[str | os.PathLike[str]]) -> ReadTracesResult:
    """Read files or folders of OTLP/JSON, Phoenix pages or Langfuse observations."""
    check_paths("read_traces", paths)
    groups: dict[str, _Group] = {}
    problems: list[TraceProblem] = []
    consumed = 0

    def report_empty(folder: str) -> None:
        problems.append(TraceProblem(folder, f"no .jsonl file in {folder}"))

    for file in discover_jsonl_files(paths, on_empty_directory=report_empty):
        try:
            with open(file, "rb") as stream:
                data = stream.read(_MAX_BYTES - consumed + 1)
        except OSError as error:
            problems.append(TraceProblem(file, f"cannot read the file ({error_message(error)})"))
            continue
        consumed += len(data)
        if consumed > _MAX_BYTES:
            raise ValueError(f"read_traces: input exceeds {_MAX_BYTES} bytes")
        text = data.decode("utf-8", errors="replace").removeprefix("\ufeff")
        if file.endswith(".json"):
            _read_line(text, file, 1, groups, problems)
        else:
            for line, content in enumerate(
                text.replace("\r\n", "\n").replace("\r", "\n").split("\n"), 1
            ):
                if content.strip(" \t"):
                    _read_line(content, file, line, groups, problems)
    traces: list[Trace] = []
    for trace_id, group in groups.items():
        if group.problem is not None:
            problems.append(group.problem)
            continue
        try:
            traces.append(_finish_trace(trace_id, group))
        except (TypeError, ValueError, OverflowError) as error:
            problems.append(TraceProblem(group.file, error_message(error), trace_id=trace_id))
    return ReadTracesResult(traces, problems)


def _invalid_constant(_: str) -> NoReturn:
    raise ValueError("non-standard JSON number")


def _parse_integer(text: str) -> int | float:
    try:
        number = int(text)
        if abs(number) <= 2**53:
            return number
        return float(text)
    except (ValueError, OverflowError):
        return -math.inf if text.startswith("-") else math.inf


def _raw_integer(text: str) -> int | float:
    try:
        return int(text)
    except ValueError:
        return -math.inf if text.startswith("-") else math.inf


class _WireFloat(float):
    """Retain a JSON number token until the OTLP field type is known."""

    text: str

    def __new__(cls, text: str) -> _WireFloat:
        value = super().__new__(cls, text)
        value.text = text
        return value


def _loads(text: str, *, preserve_integers: bool = False) -> Any:
    parser = _raw_integer if preserve_integers else _parse_integer
    return json.loads(
        text,
        parse_int=parser,
        parse_float=_WireFloat if preserve_integers else float,
        parse_constant=_invalid_constant,
    )


def _read_line(
    text: str, file: str, line: int, groups: dict[str, _Group], problems: list[TraceProblem]
) -> None:
    if nests_too_deep(text):
        problems.append(
            TraceProblem(file, "invalid JSON: nested deeper than 500 levels", line=line)
        )
        return
    try:
        value = _loads(text, preserve_integers=True)
    except (ValueError, RecursionError):
        problems.append(TraceProblem(file, "invalid JSON", line=line))
        return
    leaf_problems: list[TraceProblem] = []
    for span, resource in _records(value, file, line, problems):
        problem = _add_record(span, resource, file, line, groups)
        if problem is not None:
            leaf_problems.append(problem)
    # Report structural problems before ungrouped leaf problems in the same document.
    problems.extend(leaf_problems)


_Record = tuple[dict[str, Any], dict[str, Any]]
_RECORD_LABELS = {
    "document": "trace document",
    "resource": "resource span",
    "scope": "scope span",
    "span": "span",
}


def _records(value: Any, file: str, line: int, problems: list[TraceProblem]) -> Iterator[_Record]:
    """Walk entries independently, in source order, without recursive document calls."""
    pending: list[tuple[str, Any, dict[str, Any]]] = [("document", value, {})]
    while pending:
        kind, value, attributes = pending.pop()
        try:
            child = _record_children(kind, value, attributes)
        except (TypeError, ValueError, RecursionError) as error:
            problems.append(TraceProblem(file, error_message(error), line=line))
            continue
        if child is None:
            continue
        if len(child) == 2:
            yield child
        else:
            values, next_kind, resource = child
            pending.extend((next_kind, value, resource) for value in reversed(values))


def _record_children(
    kind: str,
    value: Any,
    attributes: dict[str, Any],
) -> tuple[list[Any], str, dict[str, Any]] | _Record | None:
    if kind == "document" and isinstance(value, list):
        return value, "document", attributes
    document = _object(value, _RECORD_LABELS[kind])
    if kind == "span":
        return document, attributes
    if kind == "resource":
        resource = document.get("resource")
        attributes = _attributes(
            None if resource is None else _object(resource, "resource").get("attributes")
        )
        scopes = _field(document, "scopeSpans", "scope_spans")
        if scopes is None:
            scopes = _field(
                document, "instrumentationLibrarySpans", "instrumentation_library_spans"
            )
        return _optional_list(scopes, "scope spans"), "scope", attributes
    if kind == "scope":
        return _optional_list(document.get("spans"), "spans"), "span", attributes
    return _document_children(document, attributes)


def _document_children(
    document: dict[str, Any], attributes: dict[str, Any]
) -> tuple[list[Any], str, dict[str, Any]] | _Record | None:
    resources = _field(document, "resourceSpans", "resource_spans")
    if resources is not None:
        return _list(resources, "resourceSpans"), "resource", attributes
    if isinstance(document.get("data"), list):
        return document["data"], "document", attributes
    if _field(document, "traceId", "trace_id") is not None:
        return document, attributes
    if "resourceSpans" in document or "resource_spans" in document:
        return None
    raise TypeError("not an OTLP trace document or observation")


def _add_record(
    raw: dict[str, Any],
    resource: dict[str, Any],
    file: str,
    line: int,
    groups: dict[str, _Group],
) -> TraceProblem | None:
    try:
        trace_id = _identifier(_field(raw, "traceId", "trace_id"), 32, "traceId")
    except (TypeError, ValueError) as error:
        return TraceProblem(file, error_message(error), line=line)
    group = groups.get(trace_id)
    if group is None:
        group = _Group(file)
        groups[trace_id] = group
    try:
        group.spans.append(_parse_span(raw, resource, trace_id))
    except (TypeError, ValueError, OverflowError, RecursionError) as error:
        if group.problem is None:
            group.problem = TraceProblem(file, error_message(error), line=line, trace_id=trace_id)
    return None


def _normalize_numbers(value: Any) -> Any:
    """Round numbers in untyped observation data, not in OTLP wire fields."""
    pending: list[dict[str, Any] | list[Any]] = []
    value = _normalize_number(value, pending)
    while pending:
        container = pending.pop()
        if isinstance(container, dict):
            for key, member in container.items():
                container[key] = _normalize_number(member, pending)
        else:
            for index, member in enumerate(container):
                container[index] = _normalize_number(member, pending)
    return value


def _normalize_number(value: Any, pending: list[dict[str, Any] | list[Any]]) -> Any:
    if isinstance(value, _WireFloat):
        return float(value)
    if isinstance(value, int) and not isinstance(value, bool) and abs(value) > 2**53:
        try:
            return float(value)
        except OverflowError:
            return -math.inf if value < 0 else math.inf
    if isinstance(value, dict | list):
        pending.append(value)
    return value


def _parse_span(raw: dict[str, Any], resource: dict[str, Any], trace_id: str) -> _Span:
    langfuse = "id" in raw and "startTime" in raw
    span_id = _identifier(
        raw.get("id") if langfuse else _field(raw, "spanId", "span_id"), 16, "spanId"
    )
    parent = (
        raw.get("parentObservationId")
        if langfuse
        else _field(raw, "parentSpanId", "parent_span_id")
    )
    parent_id = (
        None
        if parent in (None, "", "0000000000000000")
        else _identifier(parent, 16, "parentSpanId")
    )
    start = (
        _iso_time(raw.get("startTime"))
        if langfuse
        else _nano_time(_field(raw, "startTimeUnixNano", "start_time_unix_nano"))
    )
    end = (
        _iso_time(raw.get("endTime"))
        if langfuse
        else _nano_time(_field(raw, "endTimeUnixNano", "end_time_unix_nano"))
    )
    if end < start:
        raise TypeError(f"span end timestamp {end} must not precede start timestamp {start}")
    attributes = _attributes(raw.get("attributes"))
    if langfuse:
        for name in ("input", "output"):
            if name in raw:
                attributes[f"{name}.value"] = _parse_text(_normalize_numbers(raw[name]))
    else:
        _decode_mime(attributes, "input")
        _decode_mime(attributes, "output")
    status = (
        (2 if raw.get("level") == "ERROR" else 0) if langfuse else _status_code(raw.get("status"))
    )
    span_name = raw.get("name")
    if not isinstance(span_name, str) or not span_name:
        raise TypeError(f"span name must be a non-empty string, got {describe_value(span_name)}")
    return _Span(
        trace_id,
        span_id,
        parent_id,
        span_name,
        start,
        end,
        status,
        attributes,
        resource,
        _event_scores(raw.get("events")),
    )


def _identifier(value: Any, length: int, name: str) -> str:
    if (
        not isinstance(value, str)
        or len(value) != length
        or any(c not in "0123456789abcdefABCDEF" for c in value)
        or not int(value, 16)
    ):
        raise TypeError(
            f"{name} must be a nonzero {length}-digit hexadecimal id, got {describe_value(value)}"
        )
    return value.lower()


def _nano_time(value: Any) -> int:
    if isinstance(value, str) and value.isascii() and value.isdigit():
        return int(value)
    if type(value) is int and value >= 0:
        return value
    if isinstance(value, _WireFloat) and math.isfinite(value):
        # Keep the former finite-number range for decimal and exponent tokens.
        integer = _decimal_integer(value.text, max_digits=309)
        if integer is not None and integer >= 0:
            return integer
    raise TypeError(
        f"timestamp must be non-negative integer nanoseconds, got {describe_value(value)}"
    )


def _iso_time(value: Any) -> int:
    if not isinstance(value, str):
        raise TypeError(f"timestamp must be an ISO date, got {describe_value(value)}")
    match = re.fullmatch(
        r"(\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})?",
        value,
        flags=re.IGNORECASE | re.ASCII,
    )
    if match is None:
        raise TypeError(f"timestamp must be an ISO date, got {describe_value(value)}")
    try:
        base = match.group(1).replace("t", "T").replace(" ", "T")
        zone = match.group(3) or "Z"
        if zone.upper() != "Z" and (int(zone[1:3]) > 23 or int(zone[-2:]) > 59):
            raise ValueError
        parsed = datetime.fromisoformat(base + ("+00:00" if zone.upper() == "Z" else zone))
        delta = parsed - _EPOCH
        seconds = delta.days * 86_400 + delta.seconds
        if seconds < 0:
            raise ValueError
        fraction = (match.group(2) or "").ljust(9, "0")
        return seconds * 1_000_000_000 + int(fraction)
    except (ValueError, OverflowError):
        raise TypeError(f"timestamp must be an ISO date, got {describe_value(value)}") from None


def _status_code(value: Any) -> int:
    if value is None:
        return 0
    code = _object(value, "status").get("code")
    if code is None:
        return 0
    names = {"STATUS_CODE_UNSET": 0, "STATUS_CODE_OK": 1, "STATUS_CODE_ERROR": 2}
    if isinstance(code, float) and code in (0, 1, 2):
        return int(code)  # JSON `2.0` and `2e0` are the integer 2, as in TypeScript.
    return cast(int, names.get(code, code) if isinstance(code, str) else code)


def _decode_mime(attributes: dict[str, Any], prefix: str) -> None:
    mime = attributes.get(f"{prefix}.mime_type")
    if f"{prefix}.value" not in attributes or not isinstance(mime, str):
        return
    media_type = mime.split(";", 1)[0].strip(" \t").lower()
    if media_type == "application/json" or media_type.endswith("+json"):
        attributes[f"{prefix}.value"] = _parse_text(attributes.get(f"{prefix}.value"))


def _parse_text(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    if nests_too_deep(value):
        if valid_json_syntax(value):
            raise TypeError("invalid JSON: nested deeper than 500 levels")
        return value
    try:
        return _loads(value)
    except (ValueError, RecursionError):
        return value


def _event_scores(events: Any) -> dict[str, float]:
    scores: dict[str, float] = {}
    for event in _optional_list(events, "events"):
        item = _object(event, "event")
        if item.get("name") != "gen_ai.evaluation.result":
            continue
        attrs = _attributes(item.get("attributes"))
        name = attrs.get("gen_ai.evaluation.name")
        value = attrs.get("gen_ai.evaluation.score.value")
        # `_any_value` refuses a number that is not finite, so a number here is a finite score.
        if (
            isinstance(name, str)
            and name
            and isinstance(value, (int, float))
            and not isinstance(value, bool)
        ):
            scores[name] = value
    return scores


def _attributes(value: Any) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for entry in _optional_list(value, "attributes"):
        pair = _object(entry, "attribute")
        key = pair.get("key")
        if not isinstance(key, str) or key in result:
            raise TypeError(f"attribute key must be a unique string, got {describe_value(key)}")
        result[key] = _any_value(pair.get("value"), 0)
    return result


def _any_value(value: Any, depth: int) -> Any:
    if depth > 64:
        raise TypeError("AnyValue exceeds 64 levels")
    item = _object(value, "AnyValue")
    present = [(key, member) for key, member in item.items() if member is not None]
    if not present:
        return None
    if len(present) != 1:
        raise TypeError("AnyValue must have one value")
    key, member = present[0]
    if key in ("stringValue", "string_value", "bytesValue", "bytes_value"):
        if not isinstance(member, str):
            raise TypeError("AnyValue string must be a string")
        return member
    if key in ("boolValue", "bool_value"):
        if not isinstance(member, bool):
            raise TypeError("AnyValue bool must be a boolean")
        return member
    if key in ("intValue", "int_value", "doubleValue", "double_value"):
        return _any_integer(member) if key in ("intValue", "int_value") else _any_number(member)
    if key in ("arrayValue", "array_value"):
        values = _optional_list(_object(member, "array value").get("values"), "array values")
        return [_any_value(entry, depth + 1) for entry in values]
    if key in ("kvlistValue", "kvlist_value"):
        result: dict[str, Any] = {}
        for entry in _optional_list(_object(member, "kvlist value").get("values"), "kvlist values"):
            pair = _object(entry, "kvlist entry")
            name = pair.get("key")
            if not isinstance(name, str) or name in result:
                raise TypeError("kvlist key must be a unique string")
            result[name] = _any_value(pair.get("value"), depth + 1)
        return result
    raise TypeError(f"unknown AnyValue field {key}")


def _decimal_integer(text: str, *, max_digits: int = 19) -> int | None:
    """Parse the decimal before rounding; bound the number of digits before building an int."""
    match = re.fullmatch(r"(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?", text)
    if match is None:
        return None
    sign, whole, fraction, exponent = match.groups(default="")
    digits = (whole + fraction).lstrip("0")
    if not digits:
        return 0
    # An exponent this large cannot be offset by the digits of a 128 MiB source.
    magnitude = exponent.lstrip("+-0")
    if len(magnitude) > 9:
        return None
    shift = int(magnitude or "0") * (-1 if exponent.startswith("-") else 1)
    significant = digits.rstrip("0")
    zeros = len(digits) - len(significant) - len(fraction) + shift
    if zeros < 0 or len(significant) + zeros > max_digits:
        return None
    return int(sign + significant + "0" * zeros)


def _any_integer(member: Any) -> int:
    integer: int | None
    if type(member) is int:
        integer = member
    else:
        text = member.text if isinstance(member, _WireFloat) else member
        integer = _decimal_integer(text) if isinstance(text, str) else None
    if integer is None or not -(2**63) <= integer < 2**63:
        raise TypeError("AnyValue int must be a signed 64-bit integer")
    return int(float(integer))


def _any_number(member: Any) -> int | float:
    try:
        if isinstance(member, bool) or not isinstance(member, (str, int, float)):
            raise ValueError
        if isinstance(member, str) and not re.fullmatch(
            r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?", member, flags=re.ASCII
        ):
            raise ValueError
        number = float(member)
        if not math.isfinite(number):
            raise ValueError
        return int(number) if number.is_integer() else number
    except (ValueError, OverflowError):
        raise TypeError("AnyValue number must be finite") from None


def _field(value: dict[str, Any], camel: str, snake: str) -> Any:
    return value.get(camel) if value.get(camel) is not None else value.get(snake)


def _object(value: Any, name: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise TypeError(f"{name} must be an object")
    return value


def _list(value: Any, name: str) -> list[Any]:
    if not isinstance(value, list):
        raise TypeError(f"{name} must be an array")
    return value


def _optional_list(value: Any, name: str) -> list[Any]:
    return [] if value is None else _list(value, name)


def _finish_trace(trace_id: str, group: _Group) -> Trace:
    spans = group.spans
    roots = [span for span in spans if span.parent_id is None]
    if len(roots) != 1:
        raise TypeError(f"trace must have exactly one root, got {len(roots)}")
    root = roots[0]
    ids = {span.span_id for span in spans}
    for span in spans:
        if span.parent_id is not None and span.parent_id not in ids:
            raise TypeError(f"missing parent {span.parent_id}")
    first = min(span.start for span in spans)
    if first >= _YEAR_10000_NS:
        raise TypeError("trace start must be before the year 10000")
    if any(span.end >= _YEAR_10000_NS for span in spans):
        raise TypeError("trace end must be before the year 10000")
    context_trace = int(trace_id, 16)
    sources = [
        _Readable(
            span.name,
            _Context(context_trace, int(span.span_id, 16)),
            None if span.parent_id is None else _Context(context_trace, int(span.parent_id, 16)),
            span.start,
            span.end,
            _Status(_StatusCode(span.status)),
            span.attributes,
        )
        for span in spans
    ]
    converted = spans_of(sources, origin_ns=first)
    scores: dict[str, float] = {}
    for span in spans:
        scores.update(span.scores)
    start = (
        (_EPOCH + timedelta(milliseconds=first // 1_000_000))
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )
    return Trace(
        trace_id,
        root.span_id,
        start,
        str(first),
        os.path.basename(group.file),
        root.resource,
        scores,
        converted,
        tuple(span.span_id for span in spans),
    )
