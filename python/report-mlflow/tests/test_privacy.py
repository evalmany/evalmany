"""No reporter receives the private evidence of a run that sets `redact`.

One run goes through the JSON Lines, JUnit, MLflow (fake transport) and OpenTelemetry (in-memory
exporter) reporters and the console reporter. A sentinel string is in every field of evidence that
`spec/fixtures/redaction.json` lists, and it must not be in the output of any of them. It is the
twin of `scripts/test/redaction.test.mjs`. The tests are in this folder because the fake server is.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from pathlib import Path

import pytest
from mlflow_fake import FakeMlflow
from mlflow_support import HOST, asynctest
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from python.core.tests.redaction_support import (
    MARKER,
    RUN_OPTIONS,
    SENTINEL,
    fixture_eval,
    redact_fixture,
)
from trialkit.core import (
    Dataset,
    EvalCase,
    RedactionRecord,
    console_reporter,
    jsonl_file,
    junit_file,
    run_eval,
)
from trialkit.report_mlflow import mlflow_reporter
from trialkit.report_otel import otel_reporter


def spans_text(spans: Sequence[ReadableSpan]) -> str:
    """What the exporter holds about each span: its name, attributes, events and status."""
    return json.dumps(
        [
            {
                "name": span.name,
                "attributes": dict(span.attributes or {}),
                "events": [
                    {"name": event.name, "attributes": dict(event.attributes or {})}
                    for event in span.events
                ],
                "status": [span.status.status_code.name, span.status.description],
            }
            for span in spans
        ],
        default=str,
    )


@pytest.mark.parametrize("fail_skip", [False, True], ids=["identity-safe policy", "failed hook"])
@asynctest
async def test_the_sentinel_appears_in_no_reporter_output(
    tmp_path: Path, *, fail_skip: bool
) -> None:
    jsonl, junit = tmp_path / "run.jsonl", tmp_path / "run.xml"
    server = FakeMlflow(experiments=[("7", "evals")])
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    console: list[str] = []
    evaluation = fixture_eval()
    cases = [
        *evaluation.dataset.cases,
        EvalCase("planned-skip", {"text": SENTINEL}, skip=SENTINEL),
    ]

    def redact(record: RedactionRecord) -> RedactionRecord:
        if fail_skip and record["type"] == "CaseCompleted" and record.get("reason") == SENTINEL:
            raise RuntimeError(SENTINEL)
        return redact_fixture(record)

    try:
        result = await run_eval(
            fixture_eval(dataset=Dataset(cases=cases)),
            redact=redact,
            reporters=[
                jsonl_file(path=jsonl),
                junit_file(path=junit),
                mlflow_reporter(host=HOST, experiment_id="7", transport=server.transport),
                otel_reporter(tracer=provider.get_tracer("privacy-test")),
                console_reporter(write=console.append, verbose=True),
            ],
            **RUN_OPTIONS,
        )
        provider.force_flush()
    finally:
        provider.shutdown()

    assert result.reporter_errors == ()
    history = jsonl.read_text("utf-8")
    xml = junit.read_text("utf-8")
    requests = json.dumps([[call.path, call.body] for call in server.calls])
    spans = spans_text(exporter.get_finished_spans())
    printed = "\n".join(console)
    assert "redacted attachment" in history
    assert "redacted output" in history
    assert "redacted log" in xml
    assert "redacted score" in requests
    assert "redacted error" in requests
    assert "redacted attribute" in spans
    assert "redacted event data" in spans
    assert "redacted log" in spans
    assert "redacted error" in spans
    assert "redacted score" in printed
    if fail_skip:
        assert result.summary.error is not None
        assert (result.summary.error.error_class, result.summary.error.message) == (
            "misuse",
            MARKER,
        )
        skipped = [
            json.loads(line)
            for line in history.splitlines()
            if '"CaseCompleted"' in line and '"planned-skip"' in line
        ]
        assert [(event["outcome"], event["reason"]) for event in skipped] == [("skip", MARKER)]
        assert MARKER in spans
        assert f"run error (misuse): {MARKER}" in printed
    for output in (history, xml, requests, spans, printed):
        assert SENTINEL not in output
