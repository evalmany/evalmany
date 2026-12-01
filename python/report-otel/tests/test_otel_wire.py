"""The real OTLP protobuf encoder must retain accepted text and the rest of its batch."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

import pytest
from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans
from opentelemetry.sdk.trace import SpanLimits, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.sdk.trace.sampling import ALWAYS_ON

from python.core.tests.support import assert_valid_event
from trialkit.core import Event, Reporter
from trialkit.report_otel import otel_reporter

FIXTURE = Path(__file__).parents[3] / "spec/fixtures/otel-wire.json"
_SPAN_LIMITS = SpanLimits(
    max_attributes=SpanLimits.UNSET,
    max_events=SpanLimits.UNSET,
    max_links=SpanLimits.UNSET,
    max_span_attributes=SpanLimits.UNSET,
    max_event_attributes=SpanLimits.UNSET,
    max_link_attributes=SpanLimits.UNSET,
    max_attribute_length=SpanLimits.UNSET,
    max_span_attribute_length=SpanLimits.UNSET,
)


def fixture() -> dict[str, Any]:
    return cast("dict[str, Any]", json.loads(FIXTURE.read_text("utf-8")))


def test_wire_fixture_contains_valid_core_events() -> None:
    for event in fixture()["events"]:
        assert_valid_event(event)


@pytest.mark.parametrize("gen_ai", [False, True])
def test_encodes_all_shared_wire_text_without_losing_a_sibling(*, gen_ai: bool) -> None:
    row = fixture()
    events = cast("list[Event]", row["events"])
    original = json.dumps(events)
    exporter = InMemorySpanExporter()
    provider = TracerProvider(sampler=ALWAYS_ON, span_limits=_SPAN_LIMITS)
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    try:
        reporter = otel_reporter(tracer=provider.get_tracer("wire"), gen_ai=gen_ai)
        for event in events:
            reporter.on_event(event)
        spans = exporter.get_finished_spans()
        assert len(spans) == row["spanCount"]
        recorded = next(span for span in spans if "scalar" in (span.attributes or {}))
        trial = next(span for span in spans if "trialkit.trial" in (span.attributes or {}))
        run = next(span for span in spans if "trialkit.eval" in (span.attributes or {}))
        attributes = recorded.attributes or {}
        strings = attributes["strings"]
        assert isinstance(strings, (list, tuple))
        assert {
            "recordedName": recorded.name,
            "scalar": attributes["scalar"],
            "strings": list(strings),
            "logMessage": (trial.events[0].attributes or {})["trialkit.log.message"],
            "statusMessage": trial.status.description,
            "taskTraceId": (trial.attributes or {})["trialkit.task_trace_id"],
            "runLabel": (run.attributes or {})["trialkit.label.wire"],
        } == row["mapped"]
        batch = encode_spans(spans)
        wire = batch.SerializeToString()
        assert (
            sum(
                len(scope.spans)
                for resource in batch.resource_spans
                for scope in resource.scope_spans
            )
            == row["spanCount"]
        )
        for text in row["wireText"]:
            assert text.encode("utf-8") in wire, text
        assert json.dumps(events) == original
    finally:
        provider.shutdown()


def deliver(reporter: Reporter, events: list[Any]) -> None:
    for event in events:
        reporter.on_event(event)


@pytest.mark.parametrize(
    "row",
    json.loads((FIXTURE.parent / "otel-wire-keys.json").read_text("utf-8")),
    ids=lambda row: row["name"],
)
def test_preserves_attribute_key_identity(row: dict[str, Any]) -> None:
    events = fixture()["events"]
    values = {key: str(index) for index, key in enumerate(row["keys"])}
    for event in events:
        if row["target"] == "labels" and event["type"] == "RunStarted":
            event["labels"] = values
        elif event["type"] == "TrialCompleted":
            if row["target"] == "scores":
                event["scores"] = [
                    {"name": name, "version": "1", "value": index, "pass": False}
                    for index, name in enumerate(row["keys"])
                ]
            elif row["target"] == "recorded":
                event["spans"][0]["attributes"] = values
    original = json.dumps(events)
    exporter = InMemorySpanExporter()
    provider = TracerProvider(sampler=ALWAYS_ON, span_limits=_SPAN_LIMITS)
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    try:
        reporter = otel_reporter(tracer=provider.get_tracer("keys"))
        if "error" in row:
            with pytest.raises(TypeError) as raised:
                deliver(reporter, events)
            assert str(raised.value) == row["error"]
            if row["target"] == "labels":
                assert not exporter.get_finished_spans()
        else:
            deliver(reporter, events)
            spans = exporter.get_finished_spans()
            wire = encode_spans(spans).SerializeToString()
            for index, key in enumerate(row["keys"]):
                attribute = (
                    f"trialkit.label.{key}"
                    if row["target"] == "labels"
                    else f"trialkit.score.{key}.value"
                    if row["target"] == "scores"
                    else key
                )
                assert any(
                    (span.attributes or {}).get(attribute)
                    == (index if row["target"] == "scores" else str(index))
                    for span in spans
                )
                assert attribute.encode("utf-8") in wire
        assert json.dumps(events) == original
    finally:
        provider.shutdown()
