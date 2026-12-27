"""Import the shared span corpus through a real, local OpenTelemetry SDK."""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from opentelemetry.context import Context
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.sdk.trace.id_generator import IdGenerator
from opentelemetry.trace import (
    NonRecordingSpan,
    SpanContext,
    Status,
    StatusCode,
    TraceFlags,
    set_span_in_context,
)

from evalmany.core import TrialContext, jsonl_file, read_runs, run_eval
from evalmany.core.otel import spans_of
from python.core.tests.support import asynctest, single_case_eval

_FIXTURE: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/otel-spans.json").read_text(
        encoding="utf-8"
    )
)
_ORIGIN_NS = int(_FIXTURE["originNs"])


class FixtureIds(IdGenerator):
    """Use fixture identities without replacing any SDK span implementation."""

    def __init__(self) -> None:
        self._ids = iter(int(span["spanId"], 16) for span in _FIXTURE["source"])

    def generate_trace_id(self) -> int:
        return int(_FIXTURE["source"][0]["traceId"], 16)

    def generate_span_id(self) -> int:
        return next(self._ids)


@pytest.fixture
def captured_spans() -> Iterator[InMemorySpanExporter]:
    provider = TracerProvider(id_generator=FixtureIds())
    exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    try:
        tracer = provider.get_tracer("evalmany-otel-sdk-test")
        # Source order includes children before parents and a parent outside the collection.
        for source in _FIXTURE["source"]:
            context = Context()
            if "parentSpanId" in source:
                parent = SpanContext(
                    trace_id=int(source["traceId"], 16),
                    span_id=int(source["parentSpanId"], 16),
                    is_remote=False,
                    trace_flags=TraceFlags(TraceFlags.SAMPLED),
                )
                context = set_span_in_context(NonRecordingSpan(parent), context)
            span = tracer.start_span(
                source["name"],
                context=context,
                start_time=int(source["startNs"]),
                attributes=source["attributes"],
            )
            span.set_status(Status(StatusCode(source["statusCode"])))
            span.end(end_time=int(source["endNs"]))
        yield exporter
    finally:
        provider.shutdown()


def test_real_sdk_spans_preserve_topology_timing_status_and_attributes(
    captured_spans: InMemorySpanExporter,
) -> None:
    finished = captured_spans.get_finished_spans()
    assert [span.name for span in finished] == [span["name"] for span in _FIXTURE["source"]]
    assert spans_of(finished, origin_ns=_ORIGIN_NS) == tuple(_FIXTURE["expected"]["withOrigin"])
    assert spans_of(finished) == tuple(_FIXTURE["expected"]["withoutOrigin"])


def test_real_sdk_span_without_attributes() -> None:
    provider = TracerProvider()
    exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    try:
        span = provider.get_tracer("empty-attributes").start_span(
            "empty", context=Context(), start_time=_ORIGIN_NS
        )
        span.end(end_time=_ORIGIN_NS + 1)
        assert spans_of(exporter.get_finished_spans(), origin_ns=_ORIGIN_NS) == (
            {
                "name": "empty",
                "spanId": f"{span.get_span_context().span_id:016x}",
                "attributes": {},
                "status": "ok",
                "start": 0,
                "end": 0.000001,
            },
        )
    finally:
        provider.shutdown()


@asynctest
async def test_real_sdk_spans_round_trip_through_trial_and_jsonl(
    captured_spans: InMemorySpanExporter, tmp_path: Path
) -> None:
    async def task(_: str, ctx: TrialContext) -> str:
        for span in spans_of(captured_spans.get_finished_spans(), origin_ns=_ORIGIN_NS):
            ctx.span(span)
        return "right"

    result = await run_eval(single_case_eval(task), reporters=[jsonl_file(dir=tmp_path)])
    expected = _FIXTURE["expected"]["withOrigin"]
    assert result.cases[0].trials[0].spans == tuple(expected)
    (path,) = tmp_path.iterdir()
    (found,) = read_runs([path])
    (completed,) = (event for event in found.runs[0].events if event["type"] == "TrialCompleted")
    assert completed.get("spans") == expected
