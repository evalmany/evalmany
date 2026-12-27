# evalmany-report-otel

Export run, case, trial and recorded agent spans through an OpenTelemetry tracer. The reporter never registers a provider. It is the Python twin of [`@evalmany/report-otel`](https://github.com/evalmany/evalmany/blob/main/packages/report-otel/README.md): the same events give the same spans.

## Install

```sh
pip install evalmany-report-otel
```

Requires Python 3.11 or later, `evalmany-core`, and `opentelemetry-api>=1.45.2,<2`; the reporter uses your installed API. 1.45.2 is the first release unaffected by [GHSA-mf5v-w3w3-f6cg](https://github.com/advisories/GHSA-mf5v-w3w3-f6cg) and [GHSA-xcq7-p3pf-p88h](https://github.com/advisories/GHSA-xcq7-p3pf-p88h). CI tests that release.

Pass a tracer from a provider configured with an exporter, or register such a provider in your app and use the default tracer as below. The app owns provider flushing and shutdown.

## Example

```python
import asyncio

from evalmany.core import jsonl_file, run_eval
from evalmany.report_otel import otel_reporter

from triage_eval import definition  # your EvalDefinition

reporters = [jsonl_file(dir="eval-results"), otel_reporter()]
result = asyncio.run(run_eval(definition, reporters=reporters))
```

- The example opts into JSON Lines and spans. `run_eval` has no default reporter. In pytest suites, custom `reporters` replace the default file. Check `result.reporter_errors`: a tracer error ends that reporter for the run without changing the verdict. The reporter tries to end that run's open spans with `ERROR` status.
- The run span is the child of the span that is active when the run starts. A task that records spans with `ctx.span` gets them as children of its trial span.
- `gen_ai=True` adds the Datadog LLM Observability attributes and keeps the `evalmany.*` ones.

## Options

`otel_reporter(*, tracer=None, gen_ai=False)` takes keywords only. `None` selects the default. Calling the function validates the options.

| Option   | Default                                    | Meaning                                                                                                                                                              |
| -------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tracer` | `trace.get_tracer("evalmany.report_otel")` | An OpenTelemetry `Tracer` (anything with `start_span`). The default follows the provider that your app registers, also later.                                        |
| `gen_ai` | `False`                                    | A `bool`. Add Datadog attributes to run, case and trial spans, including `error.type` for a trial error with a name. The reporter adds none to recorded descendants. |

## Spans

- **Shared specification:** Python and TypeScript export identical names, parents, attributes, statuses, and nanosecond times per [`spec/reporters.md`](https://github.com/evalmany/evalmany/blob/main/spec/reporters.md) and [TypeScript `Spans`](https://github.com/evalmany/evalmany/blob/main/packages/report-otel/README.md#spans). For Datadog, follow [the TypeScript Datadog guide](https://github.com/evalmany/evalmany/blob/main/packages/report-otel/README.md#send-to-datadog-llm-observability) with `gen_ai=True` and the Python OTLP exporter.
- **Span hierarchy and timestamps:**
  - A time is an [RFC 3339 time with `Z` or an offset](https://github.com/evalmany/evalmany/blob/main/spec/run-files.md#event-times); a completion dated before its start ends the span at its start. Event times truncate to whole milliseconds; recorded relative offsets keep nanosecond precision.
  - The reporter rejects event, span, or log timestamps outside OTLP's unsigned 64-bit nanosecond range (including nonfinite recorded offsets). Event times that are no time close open spans at their own start times with `ERROR` status.
  - A case skipped before starting gets a zero-duration case span at completion time with `evalmany.reason` (when recorded) and no trial span.
  - A skipped trial keeps `skip` in both outcome attributes even when earlier trials decided the case. The case span keeps that verdict, and no score or trial completion is invented.
- **Attributes and events:**
  - An errored trial gets `ERROR` status. A completed case gets `ERROR` status when its final outcome is `error`, not when an earlier trial errored and a retry passed.
  - Omitted or `null` trial usage and token counts emit no token attributes; reported zeros emit `0`.
  - Token counts and set-check integers above $2^{53}$ in magnitude use binary64 attributes, because OTLP drops integers outside signed 64-bit range.
  - Recorded whole numbers over 53 bits export as doubles, matching JavaScript. Objects, mixed lists, and `null` become JSON text.
- **Limits, redaction, and Python runtime:**
  - The reporter replaces lone surrogates with U+FFFD in span names, string attributes, string-list elements, event text, and status messages before calling the tracer. Valid supplementary characters, source JSONL, and escaped surrogates in JSON text stay unchanged.
  - Attribute keys must be lossless UTF-8 text; valid surrogate pairs use scalar spelling. The reporter rejects empty recorded keys, lone surrogates, and distinct colliding aliases, and emits no partial completion attributes for an invalid scorer.
  - Python can export the recorded key `__proto__`, unlike the JavaScript SDK. See [shared text and key rules](https://github.com/evalmany/evalmany/blob/main/spec/reporters.md#opentelemetry-export).
  - The default tracer uses scope `evalmany.report_otel` (the module name), whereas TypeScript uses the package name.
  - `on_event` is synchronous and runs in a worker thread, so a `SimpleSpanProcessor` with a network exporter does not block the eval event loop.

### SDK limits

- Default SDKs keep only 128 events and 128 span attributes. Extra logs, checks, labels, or score attributes drop silently without a reporter error.
- The reporter does not bypass SDK limits or flush the provider; your app must flush or shut down its provider.
- To retain core's 1000 logs per trial, import `SpanLimits` from `opentelemetry.sdk.trace` and configure `TracerProvider(span_limits=SpanLimits(max_events=1000, max_attributes=1024, max_event_attributes=4))`.
- Increase `max_events` if your run has over 1000 checks.
- Size `max_attributes` for run labels, two attributes per scorer, recorded attributes, reporter metadata, and extra app instrumentation (`1024` is an example, not unlimited).

## Send to Langfuse

Install the OpenTelemetry SDK and HTTP/protobuf exporter, then send spans to `<Langfuse base URL>/api/public/otel/v1/traces` with Basic auth (`public:secret`) and `x-langfuse-ingestion-version: 4`:

```sh
pip install "opentelemetry-sdk>=1.45.2,<2" "opentelemetry-exporter-otlp-proto-http>=1.45.2,<2"
```

```python
import asyncio
import base64
import os

from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from evalmany.core import run_eval
from evalmany.report_otel import otel_reporter

from triage_eval import definition  # your EvalDefinition

keys = f"{os.environ['LANGFUSE_PUBLIC_KEY']}:{os.environ['LANGFUSE_SECRET_KEY']}"
auth = base64.b64encode(keys.encode()).decode()
provider = TracerProvider()
provider.add_span_processor(
    BatchSpanProcessor(
        OTLPSpanExporter(
            endpoint="http://localhost:3000/api/public/otel/v1/traces",
            headers={"Authorization": f"Basic {auth}", "x-langfuse-ingestion-version": "4"},
        )
    )
)
tracer = provider.get_tracer("my-evals")
try:
    result = asyncio.run(run_eval(definition, reporters=[otel_reporter(tracer=tracer)]))
finally:
    provider.shutdown()
```

See the [TypeScript Langfuse notes](https://github.com/evalmany/evalmany/blob/main/packages/report-otel/README.md#send-to-langfuse) for endpoints, metadata mapping, and `gen_ai` behavior.

## Send to Arize Phoenix

Use the same OpenTelemetry packages and send spans to `http://localhost:6006/v1/traces` (or your Phoenix Cloud endpoint):

```python
import asyncio
import os

from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from evalmany.core import run_eval
from evalmany.report_otel import otel_reporter

from triage_eval import definition  # your EvalDefinition

api_key = os.environ.get("PHOENIX_API_KEY")
provider = TracerProvider()
provider.add_span_processor(
    BatchSpanProcessor(
        OTLPSpanExporter(
            endpoint="http://localhost:6006/v1/traces",
            headers={"Authorization": f"Bearer {api_key}"} if api_key else {},
        )
    )
)
tracer = provider.get_tracer("my-evals")
try:
    result = asyncio.run(run_eval(definition, reporters=[otel_reporter(tracer=tracer)]))
finally:
    provider.shutdown()
```

See the [TypeScript Arize Phoenix notes](https://github.com/evalmany/evalmany/blob/main/packages/report-otel/README.md#send-to-arize-phoenix) for auth headers, project selection, and OpenInference span views.
