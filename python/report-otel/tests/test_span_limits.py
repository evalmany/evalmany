"""The app's real SDK limits can drop accepted reporter data without raising an error."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

from opentelemetry.sdk.trace import ReadableSpan, SpanLimits, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from evalmany.core import Event
from evalmany.report_otel import otel_reporter

SPEC = Path(__file__).parents[3] / "spec/fixtures"
LIMITS = json.loads((SPEC / "otel-span-limits.json").read_text(encoding="utf-8"))


def export_with_limits(*, configured: bool) -> tuple[ReadableSpan, ...]:
    exporter = InMemorySpanExporter()
    provider = (
        TracerProvider(
            span_limits=SpanLimits(
                max_events=LIMITS["eventLimit"],
                max_attributes=LIMITS["attributeLimit"],
                max_event_attributes=4,
            )
        )
        if configured
        else TracerProvider()
    )
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    reporter = otel_reporter(tracer=provider.get_tracer("limits"))
    log_count = LIMITS["logCount"] if configured else LIMITS["defaultLogCount"]
    text = (SPEC / "otel-export/logs.events.jsonl").read_text(encoding="utf-8")
    events: list[dict[str, Any]] = [json.loads(line) for line in text.splitlines()]
    try:
        for event in events:
            if event["type"] == "AttachmentAdded" or event.get("trial", 1) != 1:
                continue
            if event["type"] == "RunStarted":
                event["labels"] = {f"label{i}": f"value{i}" for i in range(LIMITS["labels"])}
            if event["type"] == "TrialCompleted":
                event["scores"] = [
                    {
                        "name": f"score{i}",
                        "version": "1",
                        "value": i / LIMITS["scores"],
                        "pass": True,
                    }
                    for i in range(LIMITS["scores"])
                ]
            if event["type"] == "RunCompleted":
                for i in range(LIMITS["checks"]):
                    reporter.on_event(
                        cast(
                            "Event",
                            {
                                "schemaVersion": 1,
                                "type": "CheckCompleted",
                                "runId": event["runId"],
                                "time": event["time"],
                                "name": f"check{i}",
                                "outcome": "pass",
                                "value": i,
                                "reason": f"reason{i}",
                            },
                        )
                    )
            reporter.on_event(cast("Event", event))
            if event["type"] == "TrialStarted":
                for i in range(1, log_count + 1):
                    reporter.on_event(
                        cast(
                            "Event",
                            {
                                "schemaVersion": 1,
                                "type": "AttachmentAdded",
                                "runId": event["runId"],
                                "time": event["time"],
                                "caseId": event["caseId"],
                                "trial": event["trial"],
                                "name": "evalmany.log.v1",
                                "value": {
                                    "sequence": i,
                                    "offsetMs": 0,
                                    "message": f"log{i}",
                                    "data": {"index": i},
                                },
                            },
                        )
                    )
        provider.force_flush()
        return tuple(exporter.get_finished_spans())
    finally:
        provider.shutdown()


def test_demonstrates_default_sdk_truncation_without_a_reporter_error() -> None:
    spans = export_with_limits(configured=False)
    trial = next(span for span in spans if span.name == "evalmany.trial a #1")
    run = next(span for span in spans if span.name == "evalmany.run logs")
    assert len(trial.events) == 128
    assert len(run.events) == 128
    assert trial.dropped_events == 1
    assert run.dropped_events == 1
    assert trial.dropped_attributes == 15
    assert run.dropped_attributes == 26


def test_exports_every_log_check_label_and_score_with_configured_sdk_limits() -> None:
    spans = export_with_limits(configured=True)
    trial = next(span for span in spans if span.name == "evalmany.trial a #1")
    run = next(span for span in spans if span.name == "evalmany.run logs")
    assert [
        event.attributes["evalmany.log.sequence"] for event in trial.events if event.attributes
    ] == list(range(1, LIMITS["logCount"] + 1))
    assert [
        event.attributes["evalmany.check.name"] for event in run.events if event.attributes
    ] == [f"check{i}" for i in range(LIMITS["checks"])]
    for i, event in enumerate(run.events):
        assert event.attributes == {
            "evalmany.check.name": f"check{i}",
            "evalmany.check.outcome": "pass",
            "evalmany.check.value": i,
            "evalmany.check.reason": f"reason{i}",
        }
    assert run.attributes is not None
    assert trial.attributes is not None
    for i in range(LIMITS["labels"]):
        assert run.attributes[f"evalmany.label.label{i}"] == f"value{i}"
    for i in range(LIMITS["scores"]):
        assert trial.attributes[f"evalmany.score.score{i}.value"] == i / LIMITS["scores"]
        assert trial.attributes[f"evalmany.score.score{i}.pass"] is True
    assert trial.dropped_events == run.dropped_events == 0
    assert trial.dropped_attributes == run.dropped_attributes == 0
