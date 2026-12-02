# trialkit-report-otel

Export run, case, trial and recorded agent spans through an OpenTelemetry tracer. The reporter never registers a provider. It is the Python twin of [`@trialkit/report-otel`](https://github.com/lzehrung/trialkit/blob/main/packages/report-otel/README.md): the same events give the same spans.

## Install

```sh
pip install trialkit-report-otel
```

Requires Python 3.11 or later, `trialkit-core` and `opentelemetry-api>=1.45.2,<2`; your installed API is used. 1.45.2 is the first release that no advisory affects: `opentelemetry-api` 1.45.1 and earlier have [GHSA-mf5v-w3w3-f6cg](https://github.com/advisories/GHSA-mf5v-w3w3-f6cg), and 1.45.0 and earlier also [GHSA-xcq7-p3pf-p88h](https://github.com/advisories/GHSA-xcq7-p3pf-p88h). CI tests that release.

Pass a tracer from a provider configured with an exporter, or register such a provider in your app and use the default tracer as below. The app owns provider flushing and shutdown.

## Example

```python
import asyncio

from trialkit.core import jsonl_file, run_eval
from trialkit.report_otel import otel_reporter

from triage_eval import definition  # your EvalDefinition

reporters = [jsonl_file(dir="eval-results"), otel_reporter()]
result = asyncio.run(run_eval(definition, reporters=reporters))
```

- `reporters` replaces the default file, so keep `jsonl_file` when you want the JSON Lines record. Check `result.reporter_errors`: a tracer error ends that reporter for the run and does not change a verdict. The reporter tries to end that run's open spans with `ERROR` status, then exports every span it can.
- The run span is the child of the span that is active when the run starts. A task that records spans with `ctx.span` gets them as children of its trial span.
- `gen_ai=True` adds the Datadog LLM Observability attributes and keeps the `trialkit.*` ones.

## Options

`otel_reporter(*, tracer=None, gen_ai=False)` takes keywords only. `None` selects the default. The options are checked when you call the function.

| Option   | Default                                    | Meaning                                                                                                                       |
| -------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `tracer` | `trace.get_tracer("trialkit.report_otel")` | An OpenTelemetry `Tracer` (anything with `start_span`). The default follows the provider that your app registers, also later. |
| `gen_ai` | `False`                                    | A `bool`. Add `gen_ai.*`, `error.type` and `_dd.ml_obs.metadata` attributes.                                                  |

## Spans

The [spans, attributes and events](https://github.com/lzehrung/trialkit/blob/main/packages/report-otel/README.md#spans) are those of TypeScript, and the files of [`spec/reporters.md`](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md) pin them: Python and TypeScript export the same names, parents, attributes, statuses and nanosecond times. Datadog setup is in [the TypeScript README](https://github.com/lzehrung/trialkit/blob/main/packages/report-otel/README.md#send-to-datadog-llm-observability); use `gen_ai=True` and the Python OTLP exporter.

Omitted or `null` trial usage and token counts emit no token attributes. A reported zero does.

Token counts and set-check integers above $2^{53}$ in magnitude use binary64 attributes. An integer outside the OTLP signed 64-bit range would otherwise be dropped.

RFC 3339 timestamps accept lowercase `t` and `z` and numeric timezone offsets. Event times truncate to whole milliseconds; recorded relative offsets retain nanosecond precision.

The reporter refuses event, span or log timestamps outside OTLP's unsigned 64-bit nanosecond range, including nonfinite recorded offsets read from history. If an event time is invalid, open spans end at their own start times with error status.

A skipped trial stays `skip` in both outcome attributes, even when earlier trials decided a passing or failing case. The case span keeps that verdict; no score or trial completion is invented.

A case skipped before it starts gets a zero-duration case span at its completion time, with `trialkit.reason` when recorded and no trial span.

Both reporters replace lone surrogates with U+FFFD in span names, string attributes, string-list elements, event text and status messages before calling the tracer. Valid supplementary characters, the source JSONL and escaped surrogates in JSON-text attributes stay unchanged.

Attribute keys must be lossless UTF-8 text. A valid native surrogate pair uses its scalar spelling. The reporter refuses empty recorded keys, lone surrogates and distinct aliases that are still visible, and does not publish partial completion attributes for an invalid scorer. Python can export the recorded key `__proto__`; the JavaScript SDK cannot. See the [shared text and key rules](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md#opentelemetry-export).

In Python:

- The instrumentation scope of the default tracer is `trialkit.report_otel`, the module name. TypeScript uses the package name.
- `on_event` is a plain function, so core runs it in a worker thread: a span processor that exports each span at once (`SimpleSpanProcessor` with a network exporter) does not stop the event loop of the eval.
- A whole number of more than 53 bits in a recorded attribute is exported as the double that it becomes, as in JavaScript. Objects, mixed lists and `null` become JSON text.

### SDK limits

Export depends on the app's SDK limits. Default SDKs retain only 128 events and 128 span attributes. Extra logs, checks, labels or score attributes can be dropped without a reporter error. The reporter does not bypass limits or flush the provider.

Import `SpanLimits` from `opentelemetry.sdk.trace` and use `TracerProvider(span_limits=SpanLimits(max_events=1000, max_attributes=1024, max_event_attributes=4))` in the exporter setup below. This retains core's 1000 logs per trial. Increase `max_events` for more than 1000 checks. Size `max_attributes` for run labels, two attributes per scorer, recorded attributes and reporter metadata; 1024 is an example, not an unlimited setting. Include any extra app instrumentation. The app must flush or shut down its provider.

## Send to Langfuse

Use Langfuse's [OTLP/HTTP endpoint and Basic auth](https://langfuse.com/integrations/native/opentelemetry). The public key is the username; the secret key is the password. Set both project keys in your app's environment. The full trace endpoint is `<Langfuse base URL>/api/public/otel/v1/traces`. Local Langfuse uses `http://localhost:3000`; Cloud EU uses `https://cloud.langfuse.com` (not verified). Use your region's base URL.

Install the official OpenTelemetry SDK and HTTP/protobuf exporter in your app:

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
from trialkit.core import run_eval
from trialkit.report_otel import otel_reporter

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

- The app passes its tracer directly; no global provider registration is needed. The ingestion-version header selects Langfuse v4's real-time ingestion. With no active parent span, the run names the trace `trialkit.run <eval name>`; otherwise it is a child observation in the active root span's trace. Cases and trials are descendants of the run.
- Outcomes and scores are observation metadata, not Langfuse scores or experiment results. The [official mapping](https://langfuse.com/integrations/native/opentelemetry#metadata-mapping) puts unmapped attributes at `metadata.attributes['trialkit.outcome']` and `metadata.attributes['trialkit.score.exact.value']` (not verified). Request `fields=metadata` from the v2 observations API; its default response omits metadata. Our local Langfuse 4.86.0 v2 API instead returned flattened keys: `metadata['attributes.trialkit.outcome']` and `metadata['attributes.trialkit.score.exact.value']`.
- `gen_ai=True` is not required for ingestion. For generation views, instrument the actual model calls with Langfuse or mapped GenAI/OpenInference attributes. The reporter supplies no generation input, output, model or cost, and does not turn trialkit scores into Langfuse scores.

## Send to Arize Phoenix

Use Phoenix's [OTLP/HTTP protobuf exporter](https://arize.com/docs/phoenix/tracing/concepts-tracing/otel-openinference/exporter). Self-hosted Phoenix listens on `http://localhost:6006/v1/traces`, not port 4318. For an authenticated instance, create a system API key in [Settings → API Keys](https://arize.com/docs/phoenix/self-hosting/features/authentication) and set `PHOENIX_API_KEY` in your app. The example sets `Authorization: Bearer <Phoenix API key>` only when the key is set. For [Phoenix Cloud](https://arize.com/docs/phoenix/integrations/platforms/truefoundry/truefoundry-tracing), replace the URL with `https://app.phoenix.arize.com/s/<your-space-name>/v1/traces` and use your cloud key (not verified). For a localhost-only instance started with `PHOENIX_ENABLE_AUTH=false`, leave `PHOENIX_API_KEY` unset; do not expose that instance to a network. For unauthenticated Phoenix, also unset `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_TRACES_HEADERS`: exporters inherit these headers, which can contain another backend's credentials.

Use the OpenTelemetry packages installed above:

```python
import asyncio
import os

from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from trialkit.core import run_eval
from trialkit.report_otel import otel_reporter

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

- Open the `default` project. The trace tree contains `trialkit.run`, `trialkit.case` and `trialkit.trial` spans. Outcomes and scores remain custom `trialkit.*` attributes in span details, not Phoenix evaluations. Set the provider's resource attribute `openinference.project.name` to select another project.
- `gen_ai=True` is not required and does not add OpenInference attributes. Phoenix's [LLM views](https://arize.com/docs/phoenix/tracing/concepts-tracing/otel-openinference/span-kinds) use `openinference.span.kind=LLM`, `llm.model_name`, `input.value`, `output.value` and `llm.token_count.*` on actual model spans. Recorded attributes are preserved, not translated to OpenInference.
- The run, case and trial spans have no OpenInference kind or input/output. They do not populate LLM prompt, response, model, token or cost fields. Live SDK spans are not automatically children of the trial; recorded spans are.
