"""A reporter that exports the runs of an eval as OpenTelemetry spans, through the tracer provider
of your app.

`otel_reporter` writes one span for each run, case and trial, with the times of the events, the
spans that a task recorded with `ctx.span`, and the entries of `ctx.log` as span events. It never
registers a provider. This is the Python twin of `@trialkit/report-otel`: the files in
`spec/fixtures/otel-export` pin the spans that both export.
Recorded attributes and log data can contain application data; redact them before recording.
"""

from ._reporter import otel_reporter

__all__ = ["otel_reporter"]
