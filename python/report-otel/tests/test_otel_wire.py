"""The real OTLP protobuf encoder must retain accepted text and the rest of its batch."""

from __future__ import annotations

import asyncio
import copy
import json
from collections.abc import Iterator, Mapping, Sequence
from pathlib import Path
from typing import Any

import pytest
from opentelemetry.exporter.otlp.proto.common.trace_encoder import encode_spans
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from opentelemetry.proto.trace.v1.trace_pb2 import Span as WireSpan
from opentelemetry.sdk.trace import ReadableSpan, Span, SpanLimits, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.sdk.trace.sampling import ALWAYS_ON
from opentelemetry.trace import StatusCode, Tracer

from evalmany.core import (
    CaseResult,
    Reporter,
    ScoreValue,
    TrialContext,
    jsonl_file,
    read_runs,
    run_eval,
)
from evalmany.report_otel import otel_reporter
from python.core.tests.support import assert_valid_event, single_case_eval

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = ROOT / "spec/fixtures/otel-wire.json"
WIRE = json.loads(FIXTURE.read_text("utf-8"))
TRIAL = "evalmany.trial case � 😀 #1"
OWNERS = {"labels": "evalmany.run wire � 😀", "scores": TRIAL, "recorded": "recorded � 😀"}
PAIR = chr(0xD83D) + chr(0xDE00)
SCALAR = "😀"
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


@pytest.fixture(name="capture")
def _capture() -> Iterator[tuple[Tracer, InMemorySpanExporter]]:
    exporter = InMemorySpanExporter()
    provider = TracerProvider(sampler=ALWAYS_ON, span_limits=_SPAN_LIMITS)
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    try:
        yield provider.get_tracer("wire"), exporter
    finally:
        provider.shutdown()


def test_wire_fixture_contains_valid_core_events() -> None:
    for event in WIRE["events"]:
        assert_valid_event(event)


def sdk_attributes(attributes: Mapping[str, Any] | None) -> dict[str, Any]:
    return {
        key: list(value) if isinstance(value, tuple) else value
        for key, value in (attributes or {}).items()
    }


def sdk_events(events: Sequence[Any]) -> list[dict[str, Any]]:
    return [
        {"name": event.name, "attributes": sdk_attributes(event.attributes)} for event in events
    ]


@pytest.mark.parametrize("row", WIRE["usageCases"], ids=lambda row: row["name"])
@pytest.mark.parametrize("gen_ai", [False, True])
def test_maps_wire_fields_before_serialization(
    row: dict[str, Any],
    *,
    gen_ai: bool,
    capture: tuple[Tracer, InMemorySpanExporter],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tracer, exporter = capture
    events = copy.deepcopy(WIRE["events"])
    if "usage" in row:
        next(event for event in events if event["type"] == "TrialCompleted")["usage"] = row["usage"]
    tokens = {f"evalmany.tokens.{key}": value for key, value in row["tokens"].items()}
    if gen_ai:
        tokens.update({f"gen_ai.usage.{key}_tokens": value for key, value in row["tokens"].items()})
    token_writes: dict[str, Any] = {}
    set_attributes = Span.set_attributes

    def record_attributes(span: Span, attributes: Mapping[str, Any]) -> None:
        if span.name == TRIAL:
            token_writes.update(
                (key, value)
                for key, value in attributes.items()
                if key.startswith(("evalmany.tokens.", "gen_ai.usage."))
            )
        set_attributes(span, attributes)

    monkeypatch.setattr(Span, "set_attributes", record_attributes)
    original = json.dumps(events)
    deliver(otel_reporter(tracer=tracer, gen_ai=gen_ai), events)
    assert token_writes == tokens
    spans = exporter.get_finished_spans()
    expected = {
        name: {
            "attributes": {
                **fields["attributes"],
                **(fields.get("genAiAttributes", {}) if gen_ai else {}),
                **(tokens if name == TRIAL else {}),
            },
            "status": fields["status"],
            "events": fields["events"],
        }
        for name, fields in WIRE["spans"].items()
    }
    assert len(spans) == len(expected)
    assert {
        span.name: {
            "attributes": sdk_attributes(span.attributes),
            "events": sdk_events(span.events),
            "status": {
                "code": span.status.status_code.name,
                **({"message": span.status.description} if span.status.description else {}),
            },
        }
        for span in spans
    } == expected
    assert json.dumps(events) == original


def deliver(reporter: Reporter, events: Sequence[Any]) -> None:
    for event in events:
        reporter.on_event(event)


def wire_spans(spans: Sequence[ReadableSpan]) -> dict[str, WireSpan]:
    payload = encode_spans(spans).SerializeToString()
    request = ExportTraceServiceRequest.FromString(payload)
    return {
        span.name: span
        for resource in request.resource_spans
        for scope in resource.scope_spans
        for span in scope.spans
    }


def timestamp_events(row: dict[str, Any]) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = copy.deepcopy(WIRE["events"])
    if "terminalTime" in row:
        events = [
            event
            for event in events
            if event["type"] in ("RunStarted", "CaseStarted", "TrialStarted", "RunCompleted")
        ]
    for event in events:
        if "terminalTime" not in row or event["type"] == "TrialStarted":
            event["time"] = row.get("time", event["time"])
        if event["type"] == "AttachmentAdded":
            event["value"] = {"sequence": 1, "offsetMs": row.get("logOffset", 0), "message": "wire"}
        elif event["type"] == "TrialCompleted":
            event["spans"] = [
                {"name": "ordinary", "spanId": "ordinary", "status": "ok", "attributes": {}},
                {
                    "name": "candidate",
                    "spanId": "candidate",
                    "status": "ok",
                    "start": row["start"],
                    "end": row["end"],
                    "attributes": {},
                },
            ]
        elif event["type"] == "RunCompleted":
            event["time"] = row.get("terminalTime", event["time"])
    return events


@pytest.mark.parametrize("row", WIRE["timestampCases"], ids=lambda row: row["name"])
def test_keeps_the_otlp_batch_encodable(
    row: dict[str, Any], capture: tuple[Tracer, InMemorySpanExporter]
) -> None:
    tracer, exporter = capture
    events = timestamp_events(row)

    reporter = otel_reporter(tracer=tracer)
    error_at = row.get("errorAt")
    if error_at is None:
        deliver(reporter, events)
    else:
        with pytest.raises(ValueError, match=f"{error_at}.*OTLP uint64"):
            deliver(reporter, events)
    spans = wire_spans(exporter.get_finished_spans())
    if "terminalTime" in row:
        assert list(spans) == [TRIAL, "evalmany.case case � 😀", OWNERS["labels"]]
        for span in spans.values():
            assert span.status.code == 2  # OTLP STATUS_CODE_ERROR
            assert span.end_time_unix_nano == span.start_time_unix_nano
        return
    if error_at != "trial log offsetMs":
        assert "ordinary" in spans
    if error_at is None:
        candidate = spans["candidate"]
        assert str(candidate.start_time_unix_nano) == row["startNs"]
        assert str(candidate.end_time_unix_nano) == row["endNs"]
        assert [str(event.time_unix_nano) for event in spans[TRIAL].events] == [row["endNs"]]
    elif error_at != "event time":
        assert "candidate" not in spans


def events_with_keys(target: str, keys: Sequence[str]) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = copy.deepcopy(WIRE["events"])
    values = {key: str(index) for index, key in enumerate(keys)}
    for event in events:
        if target == "labels" and event["type"] == "RunStarted":
            event["labels"] = values
        elif event["type"] == "TrialCompleted":
            if target == "scores":
                event.pop("error", None)
                event["outcome"] = "pass"
                event["usage"] = {"inputTokens": 2, "outputTokens": 3}
                event["scores"] = [
                    {"name": name, "version": "1", "value": index, "pass": True}
                    for index, name in enumerate(keys)
                ]
            elif target == "recorded":
                event["spans"][0]["attributes"] = values
    return events


def attribute_name(target: str, key: str) -> str:
    if target == "labels":
        return f"evalmany.label.{key}"
    if target == "scores":
        return f"evalmany.score.{key}.value"
    return key


@pytest.mark.parametrize("gen_ai", [False, True])
@pytest.mark.parametrize(
    "row",
    json.loads((FIXTURE.parent / "otel-wire-keys.json").read_text("utf-8")),
    ids=lambda row: row["name"],
)
def test_preserves_attribute_key_identity(
    row: dict[str, Any], *, gen_ai: bool, capture: tuple[Tracer, InMemorySpanExporter]
) -> None:
    tracer, exporter = capture
    target = row["target"]
    events = events_with_keys(target, row["keys"])
    original = json.dumps(events)
    reporter = otel_reporter(tracer=tracer, gen_ai=gen_ai)
    if "error" in row:
        with pytest.raises(TypeError) as raised:
            deliver(reporter, events)
        assert str(raised.value) == row["error"]
        spans = exporter.get_finished_spans()
        if target == "labels":
            assert not spans
        if target == "scores":
            trial = next(span for span in spans if span.name == TRIAL)
            assert trial.status.status_code == StatusCode.ERROR
            assert trial.status.description == f"reporter stopped: {row['error']}"
            assert dict(trial.attributes or {}) == {
                "evalmany.case_id": "case � 😀",
                "evalmany.trial": 1,
                **({"gen_ai.operation.name": "invoke_agent"} if gen_ai else {}),
            }
            assert sdk_events(trial.events) == WIRE["spans"][TRIAL]["events"]
        if target == "recorded":
            assert OWNERS[target] not in {span.name for span in spans}
    else:
        deliver(reporter, events)
        owner = next(span for span in exporter.get_finished_spans() if span.name == OWNERS[target])
        for index, key in enumerate(row["keys"]):
            assert (owner.attributes or {})[attribute_name(target, key)] == (
                index if target == "scores" else str(index)
            )
        if target == "recorded":
            wire = wire_spans(exporter.get_finished_spans())[owner.name]
            assert {item.key: item.value.string_value for item in wire.attributes} == {
                key: str(index) for index, key in enumerate(row["keys"])
            }
    assert json.dumps(events) == original


@pytest.mark.parametrize("target", OWNERS)
@pytest.mark.parametrize("keys", [(PAIR, SCALAR), (SCALAR, PAIR)])
def test_refuses_visible_native_aliases(
    target: str, keys: tuple[str, str], capture: tuple[Tracer, InMemorySpanExporter]
) -> None:
    tracer, _ = capture
    with pytest.raises(TypeError, match="same UTF-8 spelling"):
        deliver(otel_reporter(tracer=tracer), events_with_keys(target, keys))


@pytest.mark.parametrize(
    ("target", "keys", "expected"),
    [("labels", [PAIR], "0"), ("scores", [PAIR], 0), ("scores", [PAIR, PAIR], 1)],
)
def test_native_pair_exports_as_one_scalar_and_exact_score_repeats_use_the_last_value(
    target: str,
    keys: list[str],
    expected: str | int,
    capture: tuple[Tracer, InMemorySpanExporter],
) -> None:
    tracer, exporter = capture
    deliver(otel_reporter(tracer=tracer), events_with_keys(target, keys))
    owner = next(span for span in exporter.get_finished_spans() if span.name == OWNERS[target])
    assert (owner.attributes or {})[attribute_name(target, SCALAR)] == expected


def test_native_recorded_pair_exports_live_and_from_jsonl(
    tmp_path: Path, capture: tuple[Tracer, InMemorySpanExporter], monkeypatch: pytest.MonkeyPatch
) -> None:
    # pytest's importlib mode does not put the repository's scripts on the import path.
    monkeypatch.syspath_prepend(str(ROOT))
    from scripts.parity.otel_ops import wire_fields

    tracer, exporter = capture
    path = tmp_path / "run.jsonl"

    async def task(_: str, ctx: TrialContext) -> str:
        ctx.span(
            {"name": "paired key", "spanId": "1", "status": "ok", "attributes": {PAIR: "kept"}}
        )
        return "right"

    result = asyncio.run(
        run_eval(
            single_case_eval(task),
            reporters=[otel_reporter(tracer=tracer), jsonl_file(path=path)],
        )
    )
    assert result.reporter_errors == ()
    (found,) = read_runs([path])
    assert not found.problems
    live = exporter.get_finished_spans()
    exporter.clear()
    deliver(otel_reporter(tracer=tracer), found.runs[0].events)
    for spans in (live, exporter.get_finished_spans()):
        assert len(spans) == 4
        child = next(span for span in spans if span.name == "paired key")
        assert dict(child.attributes or {}) == {SCALAR: "kept"}
        wire = encode_spans(spans).SerializeToString()
        assert wire_fields(wire)["paired key"]["attributes"] == {SCALAR: "kept"}


@pytest.mark.parametrize("gen_ai", [False, True])
def test_exports_wide_numeric_evidence_live_and_from_jsonl(
    tmp_path: Path, capture: tuple[Tracer, InMemorySpanExporter], *, gen_ai: bool
) -> None:
    class Check:
        def __init__(self, name: str, value: int) -> None:
            self.name = name
            self.value = value

        def evaluate(self, _: Sequence[CaseResult]) -> ScoreValue:
            return ScoreValue(self.value, passed=True)

    def task(_: str, ctx: TrialContext) -> str:
        ctx.add_usage(input_tokens=2**65, output_tokens=1)
        return "right"

    tracer, exporter = capture
    path = tmp_path / "run.jsonl"
    checks = {"ordinary": 1, "positive": 2**64, "negative": -(2**64)}
    result = asyncio.run(
        run_eval(
            single_case_eval(task, checks=[Check(name, value) for name, value in checks.items()]),
            reporters=[otel_reporter(tracer=tracer, gen_ai=gen_ai), jsonl_file(path=path)],
        )
    )
    assert result.reporter_errors == ()
    (found,) = read_runs([path])
    assert not found.problems
    live = exporter.get_finished_spans()
    exporter.clear()
    deliver(otel_reporter(tracer=tracer, gen_ai=gen_ai), found.runs[0].events)

    for sdk_spans in (live, exporter.get_finished_spans()):
        spans = wire_spans(sdk_spans)
        trial = next(span for name, span in spans.items() if name.startswith("evalmany.trial "))
        tokens = {
            item.key: (kind, getattr(item.value, kind))
            for item in trial.attributes
            if item.key.startswith(("evalmany.tokens.", "gen_ai.usage."))
            and (kind := item.value.WhichOneof("value")) is not None
        }
        expected = {
            "evalmany.tokens.input": ("double_value", float(2**65)),
            "evalmany.tokens.output": ("int_value", 1),
        }
        if gen_ai:
            expected["gen_ai.usage.input_tokens"] = expected["evalmany.tokens.input"]
            expected["gen_ai.usage.output_tokens"] = expected["evalmany.tokens.output"]
        assert tokens == expected
        run = next(span for name, span in spans.items() if name.startswith("evalmany.run "))
        for event in run.events:
            assert event.name == "evalmany.check"
            fields = {item.key: item.value for item in event.attributes}
            name = fields["evalmany.check.name"].string_value
            value = fields["evalmany.check.value"]
            kind = "int_value" if name == "ordinary" else "double_value"
            assert value.WhichOneof("value") == kind
            assert getattr(value, kind) == checks[name]
        assert len(run.events) == len(checks)
