"""Import finished OpenTelemetry SDK spans into core spans without an SDK dependency."""

from __future__ import annotations

import heapq
import json
import math
from collections.abc import Iterable, Mapping
from typing import Any, Literal, NamedTuple, NoReturn, Protocol, cast

from evalmany.core._errors import misuse
from evalmany.core._json_syntax import valid_json_syntax
from evalmany.core._jsonl import read_json_int
from evalmany.core._jsontext import nests_too_deep
from evalmany.core._spans import Span, check_span_count, span_error, validate_spans

__all__ = [
    "ReadableSpan",
    "SpanContext",
    "SpanStatus",
    "SpanStatusCode",
    "spans_of",
]

_NANOSECONDS_PER_MILLISECOND = 1_000_000
_JSON_ENCODED_ATTRIBUTES = frozenset(
    {
        "gen_ai.input.messages",
        "gen_ai.output.messages",
        "gen_ai.system_instructions",
        "gen_ai.tool.definitions",
        "gen_ai.tool.call.arguments",
        "gen_ai.tool.call.result",
    }
)
_MISSING = object()


class SpanContext(Protocol):
    """The OpenTelemetry span-context fields this converter reads."""

    @property
    def trace_id(self) -> int: ...

    @property
    def span_id(self) -> int: ...


class SpanStatusCode(Protocol):
    """The OpenTelemetry status-code field this converter reads."""

    @property
    def value(self) -> object: ...


class SpanStatus(Protocol):
    """The OpenTelemetry span-status field this converter reads."""

    @property
    def status_code(self) -> SpanStatusCode: ...


class ReadableSpan(Protocol):
    """The finished OpenTelemetry SDK span fields this converter reads."""

    @property
    def name(self) -> str: ...

    @property
    def context(self) -> SpanContext | None: ...

    @property
    def parent(self) -> SpanContext | None: ...

    @property
    def start_time(self) -> int | None: ...

    @property
    def end_time(self) -> int | None: ...

    @property
    def status(self) -> SpanStatus: ...

    @property
    def attributes(self) -> Mapping[str, object] | None: ...


class _Context(NamedTuple):
    trace_id: int
    span_id: str


class _ImportedSpan(NamedTuple):
    source_index: int
    name: object
    trace_id: int
    span_id: str
    parent_span_id: str | None
    start_ns: int
    end_ns: int
    attributes: dict[Any, object]
    status: Literal["ok", "error"]


SourceContainer = Mapping[Any, object] | list[object] | tuple[object, ...]
TargetContainer = dict[Any, object] | list[object]


_Memo = dict[int, tuple[SourceContainer, TargetContainer]]


class _Copy(NamedTuple):
    source: SourceContainer
    target: TargetContainer
    decode_attributes: bool


def spans_of(
    readable_spans: Iterable[ReadableSpan], *, origin_ns: int | None = None
) -> tuple[Span, ...]:
    """Converts app-collected, ended OpenTelemetry spans from one trace into core spans.

    The caller owns collection. This function does not read tracing globals, register a processor,
    or import resources, events or links.
    """
    origin = _origin(origin_ns)
    spans, by_id = _import_spans(readable_spans)
    if origin is not None:
        _reject_origins_after_starts(spans, origin)
    ordered = _parent_first(spans, by_id)
    return validate_spans([_core_span(span, by_id, origin) for span in ordered], "spans_of")


def _origin(origin_ns: int | None) -> int | None:
    if origin_ns is None:
        return None
    if isinstance(origin_ns, bool) or not isinstance(origin_ns, int) or origin_ns < 0:
        _bad("origin_ns", "an integer >= 0", origin_ns)
    return origin_ns


def _import_spans(
    readable_spans: Iterable[ReadableSpan],
) -> tuple[list[_ImportedSpan], dict[str, _ImportedSpan]]:
    try:
        iterator = iter(readable_spans)
    except TypeError:
        _bad("readable_spans", "an iterable", readable_spans)
    spans: list[_ImportedSpan] = []
    by_id: dict[str, _ImportedSpan] = {}
    trace_id: int | None = None
    for index, source in enumerate(iterator):
        check_span_count("spans_of", index + 1)
        span = _import_span(source, index)
        if trace_id is None:
            trace_id = span.trace_id
        elif span.trace_id != trace_id:
            _bad("context.trace_id", "one trace id", span.trace_id)
        if span.span_id in by_id:
            _bad("context.span_id", "a unique span id", span.span_id)
        by_id[span.span_id] = span
        spans.append(span)
    return spans, by_id


def _import_span(source: object, index: int) -> _ImportedSpan:
    context = _context_of(_read(source, "context"), f"readable_spans[{index}].context")
    parent = _read(source, "parent")
    parent_context = None if parent is _MISSING or parent is None else _context_of(parent, "parent")
    if parent_context is not None and parent_context.trace_id != context.trace_id:
        _bad("parent.trace_id", "the span trace id", parent_context.trace_id)
    start_ns = _time_of(_read(source, "start_time"), f"readable_spans[{index}].start_time")
    end_value = _read(source, "end_time")
    if end_value is _MISSING or end_value is None:
        raise misuse(TypeError(f"spans_of: readable_spans[{index}] is not finished"))
    end_ns = _time_of(end_value, f"readable_spans[{index}].end_time")
    if end_ns < start_ns:
        raise misuse(
            TypeError(f"spans_of: readable_spans[{index}].end_time must not precede start_time")
        )
    return _ImportedSpan(
        source_index=index,
        name=_read(source, "name"),
        trace_id=context.trace_id,
        span_id=context.span_id,
        parent_span_id=None if parent_context is None else parent_context.span_id,
        start_ns=start_ns,
        end_ns=end_ns,
        attributes=_attributes_of(_read(source, "attributes"), index),
        status=_status_of(_read(source, "status"), index),
    )


def _read(source: object, name: str) -> object:
    try:
        return cast(object, getattr(source, name))
    except Exception:
        return _MISSING


def _context_of(value: object, field: str) -> _Context:
    trace_id = _identifier(_read(value, "trace_id"), 128, f"{field}.trace_id")
    span_id = _identifier(_read(value, "span_id"), 64, f"{field}.span_id")
    return _Context(trace_id=trace_id, span_id=f"{span_id:016x}")


def _identifier(value: object, bits: int, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0 or value >= 2**bits:
        _bad(field, f"a non-zero {bits // 4}-digit lowercase hex id", value)
    return value


def _time_of(value: object, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        _bad(field, "an integer >= 0", value)
    return value


def _attributes_of(value: object, index: int) -> dict[Any, object]:
    if not isinstance(value, Mapping):
        _bad(f"readable_spans[{index}].attributes", "a mapping", value)
    return cast("dict[Any, object]", _json_shape(value, decode_attributes=True))


def _json_shape(value: object, *, decode_attributes: bool = False) -> object:
    target = _target_for(value)
    if target is None:
        return value
    source = cast("SourceContainer", value)
    # The memo holds each source, so that no id is reused by a container that a read made.
    memo: _Memo = {id(source): (source, target)}
    pending = [_Copy(source, target, decode_attributes)]
    while pending:
        current = pending.pop()
        if isinstance(current.source, Mapping):
            _copy_mapping(current, memo, pending)
        else:
            _copy_array(current, memo, pending)
    return target


def _target_for(value: object) -> TargetContainer | None:
    if isinstance(value, Mapping):
        return {}
    if isinstance(value, list | tuple):
        return []
    return None


def _copy_mapping(current: _Copy, memo: _Memo, pending: list[_Copy]) -> None:
    target = cast("dict[Any, object]", current.target)
    source = cast("Mapping[Any, object]", current.source)
    for key, raw_member in source.items():
        member = _decode_attribute(key, raw_member) if current.decode_attributes else raw_member
        target[key] = _normalized_member(member, memo, pending)


def _copy_array(current: _Copy, memo: _Memo, pending: list[_Copy]) -> None:
    target = cast("list[object]", current.target)
    source = cast("list[object] | tuple[object, ...]", current.source)
    for member in source:
        target.append(_normalized_member(member, memo, pending))


def _normalized_member(member: object, memo: _Memo, pending: list[_Copy]) -> object:
    target = _target_for(member)
    if target is None:
        return member
    source = cast("SourceContainer", member)
    known = memo.get(id(source))
    if known is not None:
        return known[1]
    memo[id(source)] = (source, target)
    pending.append(_Copy(source, target, decode_attributes=False))
    return target


def _decode_attribute(key: object, value: object) -> object:
    if (
        not isinstance(key, str)
        or key not in _JSON_ENCODED_ATTRIBUTES
        or not isinstance(value, str)
    ):
        return value
    if nests_too_deep(value):
        if valid_json_syntax(value):
            raise span_error("spans_of", "attributes exceed 500 JSON levels", 501)
        return value
    try:
        return cast(
            object,
            json.loads(value, parse_constant=_invalid_json_constant, parse_int=read_json_int),
        )
    except (ValueError, RecursionError):
        return value


def _invalid_json_constant(_: str) -> NoReturn:
    raise ValueError("non-standard JSON number")


def _status_of(value: object, index: int) -> Literal["ok", "error"]:
    status_code = _read(value, "status_code")
    code = _read(status_code, "value")
    if isinstance(code, int) and not isinstance(code, bool):
        if code in (0, 1):
            return "ok"
        if code == 2:
            return "error"
    return _bad(f"readable_spans[{index}].status.status_code.value", "0, 1 or 2", code)


def _link_parents(
    spans: Iterable[_ImportedSpan], by_id: Mapping[str, _ImportedSpan]
) -> tuple[dict[str, list[_ImportedSpan]], dict[str, int]]:
    children: dict[str, list[_ImportedSpan]] = {span.span_id: [] for span in spans}
    parents = {span.span_id: 0 for span in spans}
    for span in spans:
        if span.parent_span_id is None:
            continue
        parent = by_id.get(span.parent_span_id)
        if parent is None:
            continue
        children[parent.span_id].append(span)
        parents[span.span_id] += 1
    return children, parents


def _reject_origins_after_starts(spans: Iterable[_ImportedSpan], origin_ns: int) -> None:
    for span in spans:
        if origin_ns > span.start_ns:
            raise misuse(TypeError("spans_of: origin_ns must not be after a span start"))


def _parent_first(
    spans: Iterable[_ImportedSpan], by_id: Mapping[str, _ImportedSpan]
) -> list[_ImportedSpan]:
    children, parents = _link_parents(spans, by_id)
    ready = [
        (span.start_ns, span.source_index, span) for span in spans if parents[span.span_id] == 0
    ]
    heapq.heapify(ready)
    ordered: list[_ImportedSpan] = []
    while ready:
        _, _, span = heapq.heappop(ready)
        ordered.append(span)
        for child in children[span.span_id]:
            parents[child.span_id] -= 1
            if parents[child.span_id] == 0:
                heapq.heappush(ready, (child.start_ns, child.source_index, child))
    if len(ordered) != len(parents):
        raise misuse(TypeError("spans_of: parent spans contain a cycle"))
    return ordered


def _core_span(
    span: _ImportedSpan, by_id: Mapping[str, _ImportedSpan], origin_ns: int | None
) -> dict[str, object]:
    result: dict[str, object] = {
        "name": span.name,
        "spanId": span.span_id,
        "attributes": span.attributes,
        "status": span.status,
    }
    if span.parent_span_id is not None and span.parent_span_id in by_id:
        result["parentSpanId"] = span.parent_span_id
    if origin_ns is not None:
        result["start"] = _relative_milliseconds(span.start_ns, origin_ns)
        result["end"] = _relative_milliseconds(span.end_ns, origin_ns)
    return result


def _relative_milliseconds(time_ns: int, origin_ns: int) -> float:
    try:
        milliseconds = (time_ns - origin_ns) / _NANOSECONDS_PER_MILLISECOND
    except OverflowError:
        raise misuse(TypeError("spans_of: relative time must be finite")) from None
    if not math.isfinite(milliseconds):
        raise misuse(TypeError("spans_of: relative time must be finite"))
    return milliseconds


def _bad(field: str, expected: str, value: object) -> NoReturn:
    raise span_error("spans_of", f"{field} must be {expected}", value)
