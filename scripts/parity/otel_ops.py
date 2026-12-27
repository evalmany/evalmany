"""The OpenTelemetry operation of the parity runner.

`otel_reporter` exports the events through a local in-memory provider. The answer omits span and
trace ids. What remains is the name, the ancestor names, the start and end, the attributes, the
events and the status, in the order the spans ended.

The provider samples every span and raises the attribute and event caps above the generated
histories. An `OTEL_*` limit in the environment cannot drop a value on one side only. Nothing is
registered as the process-wide provider, and the provider does not stay for shutdown.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.sdk.trace import ReadableSpan, SpanLimits, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.sdk.trace.sampling import ALWAYS_ON

from evalmany.core import Event
from evalmany.report_otel import otel_reporter

# Above anything a generated history sets on one span. Length stays unlimited, the SDK default.
_LIMITS = SpanLimits(
    max_attributes=1024,
    max_events=1024,
    max_links=1024,
    max_span_attributes=1024,
    max_event_attributes=1024,
    max_link_attributes=1024,
    max_attribute_length=SpanLimits.UNSET,
    max_span_attribute_length=SpanLimits.UNSET,
)


def exported_spans(events: Sequence[Event], *, gen_ai: bool) -> list[dict[str, Any]]:
    """The spans exported for `events` with `gen_ai` passed to `otel_reporter`."""
    return _project(_capture(events, gen_ai=gen_ai))


def exported_wire(events: Sequence[Event], *, gen_ai: bool) -> dict[str, Any]:
    """The projected fields of the Python exporter's actual OTLP request."""
    spans = _capture(events, gen_ai=gen_ai)
    return wire_fields(encode_spans(spans).SerializeToString())


def _capture(events: Sequence[Event], *, gen_ai: bool) -> tuple[ReadableSpan, ...]:
    exporter = InMemorySpanExporter()
    provider = TracerProvider(sampler=ALWAYS_ON, shutdown_on_exit=False, span_limits=_LIMITS)
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    try:
        reporter = otel_reporter(tracer=provider.get_tracer("parity"), gen_ai=gen_ai)
        for event in events:
            reporter.on_event(event)
        return tuple(exporter.get_finished_spans())
    finally:
        provider.shutdown()


def _project(spans: Sequence[ReadableSpan]) -> list[dict[str, Any]]:
    by_id = {_span_id(span): span for span in spans}
    return [_span(span, by_id) for span in spans]


def _span(span: ReadableSpan, by_id: Mapping[int, ReadableSpan]) -> dict[str, Any]:
    path = _ancestors(span, by_id)
    return {
        "name": span.name,
        "parent": path if path else None,
        "startNs": _ns(span.start_time, "start"),
        "endNs": _ns(span.end_time, "end"),
        "attributes": _plain(span.attributes or {}),
        "events": [_event(event) for event in span.events],
        "status": _status(span),
    }


def _ancestors(span: ReadableSpan, by_id: Mapping[int, ReadableSpan]) -> list[str]:
    parent = span.parent
    if parent is None:
        return []
    found = by_id.get(parent.span_id)
    if found is None:
        return []
    return [*_ancestors(found, by_id), found.name]


def _event(event: Any) -> dict[str, Any]:
    return {
        "name": event.name,
        "timeNs": _ns(event.timestamp, "event time"),
        "attributes": _plain(event.attributes or {}),
    }


def _status(span: ReadableSpan) -> dict[str, str]:
    description = span.status.description
    if description is None:
        return {"code": span.status.status_code.name}
    return {"code": span.status.status_code.name, "message": description}


def _plain(value: object) -> object:
    """JSON values. The SDK keeps a list as a tuple; the comparison wants a list."""
    if isinstance(value, Mapping):
        return {str(key): _plain(item) for key, item in value.items()}
    if isinstance(value, tuple | list):
        return [_plain(item) for item in value]
    return value


def _span_id(span: ReadableSpan) -> int:
    context = span.get_span_context()
    if context is None:
        raise RuntimeError("a finished span has no context")
    return context.span_id


def _ns(value: int | None, what: str) -> str:
    if value is None:
        raise RuntimeError(f"a finished span has no {what}")
    return str(value)


_WIRE_STATUS = ("UNSET", "OK", "ERROR")


def wire_fields(payload: bytes) -> dict[str, Any]:
    """Named span and event fields from the installed OTLP protobuf schema."""
    batch = ExportTraceServiceRequest.FromString(payload)
    fields: dict[str, Any] = {}
    for resource in batch.resource_spans:
        for scope in resource.scope_spans:
            for span in scope.spans:
                if span.name in fields:
                    raise ValueError(f"duplicate span name in OTLP fixture: {span.name}")
                status = {"code": _WIRE_STATUS[span.status.code]}
                if span.status.message:
                    status["message"] = span.status.message
                fields[span.name] = {
                    "status": status,
                    "attributes": _wire_attributes(span.attributes),
                    "events": [
                        {"name": event.name, "attributes": _wire_attributes(event.attributes)}
                        for event in span.events
                    ],
                }
    return fields


def _wire_attributes(items: Sequence[Any]) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    for item in items:
        if item.key in fields:
            raise ValueError(f"duplicate OTLP attribute: {item.key}")
        fields[item.key] = _wire_value(item.value)
    return fields


def _wire_value(value: Any) -> Any:
    field = value.WhichOneof("value")
    if field == "array_value":
        return [_wire_value(item) for item in value.array_value.values]
    if field in ("string_value", "bool_value", "int_value", "double_value"):
        return getattr(value, field)
    raise ValueError(f"unexpected OTLP attribute type in fixture: {field}")
