# @trialkit/report-otel

Export run, case, trial, and recorded agent spans through an OpenTelemetry tracer. The reporter never registers a provider.

## Install

```sh
npm install --save-dev @trialkit/report-otel @trialkit/core @opentelemetry/api
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peers: `@trialkit/core` and `@opentelemetry/api` `^1.0.0`; no other dependencies. CI tests the API floor.

Pass a tracer from a provider configured with an exporter, or register such a provider in your app and use the default tracer as below. The app owns provider flushing and shutdown.

## Example

```ts
import { runEval } from '@trialkit/core';
import { otelReporter } from '@trialkit/report-otel';

await runEval(definition, { reporters: [otelReporter()] });
```

- In a runner suite, `reporters` replaces the default file; add `jsonlFile({ dir: 'eval-results' })` if needed.
- Shared reporters keep state per run. Tracer errors become core reporter errors and disable that reporter for the run; the reporter tries to end that run's open spans with ERROR status, then exports every span it can.
- `genAi: true` adds Datadog LLM Observability attributes without removing `trialkit.*`.

## Reference

Exports: `otelReporter(options?)`, `OtelReporterOptions`, `OtelTracer`, `OtelSpan`, `OtelSpanOptions`. Custom tracers provide `startSpan`; spans provide `spanContext`, `setAttribute`, `setStatus`, `addEvent`, and `end`. `OtelSpanOptions` accepts optional `startTime` and `attributes`; times are `Date` or `[seconds, nanoseconds]`.

| Option   | Default                                    | Meaning                                  |
| -------- | ------------------------------------------ | ---------------------------------------- |
| `tracer` | `trace.getTracer('@trialkit/report-otel')` | Tracer with `startSpan`.                 |
| `genAi`  | `false`                                    | Add Datadog-compatible GenAI attributes. |

At runtime, `null` or `undefined` uses the option's default. Otherwise, a tracer without `startSpan` or a non-boolean `genAi` throws `TypeError` at creation.

## Spans

| Span                            | Parent         | Attributes                                                                                                                                                                    |
| ------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trialkit.run <eval name>`      | Active context | `trialkit.eval`, `trialkit.run_id`, `trialkit.dataset.hash`, `trialkit.label.<key>`, `trialkit.ok`, optional `trialkit.stopped_by` and `trialkit.config_hash`.                |
| `trialkit.case <case id>`       | Run            | `trialkit.case_id`, `trialkit.outcome`.                                                                                                                                       |
| `trialkit.trial <case id> #<n>` | Case           | `trialkit.case_id`, `trialkit.trial`, `trialkit.outcome`, `trialkit.score.<name>.value` / `.pass`, optional `trialkit.tokens.input` / `.output` and `trialkit.task_trace_id`. |

Event times set span start and end. `CheckCompleted` adds `trialkit.check` on the run with `trialkit.check.name`, `.outcome`, and optional `.value` and `.reason`. An errored trial and its case get ERROR status and the error message; a skipped open trial ends at `CaseCompleted` with outcome `skip`.

Omitted or `null` trial usage and token counts emit no token attributes. A reported zero does.

A skipped trial stays `skip` in both outcome attributes, even when earlier trials decided a passing or failing case. The case span keeps that verdict; no score or trial completion is invented.

A case skipped before it starts gets a zero-duration case span at its completion time, with `trialkit.reason` when recorded and no trial span.

RFC 3339 timestamps accept lowercase `t` and `z` and numeric timezone offsets. Event times truncate to whole milliseconds; recorded relative offsets retain nanosecond precision.

The reporter refuses event, span or log timestamps outside OTLP's unsigned 64-bit nanosecond range, including nonfinite recorded offsets read from history. If an event time is invalid, open spans end at their own start times with error status.

Each valid `trialkit.log.v1` attachment adds a `trialkit.log` event on its trial span at the recorded offset. Its attributes are `trialkit.log.sequence`, `trialkit.log.message` and optional JSON text `trialkit.log.data`. Logs before a skip remain on the trial span. No OpenTelemetry logging provider is needed.

Recorded `TrialCompleted.spans` become trial descendants using recorded parent ids. Missing parents attach to the trial; parents start first and children end first. Offsets are milliseconds from trial start with nanosecond precision: absent start uses trial start, absent end uses the later of trial completion and start, and end before start is clamped. Primitive attributes and homogeneous primitive arrays remain attributes; objects, mixed arrays, and `null` become JSON text. Captured messages and tool data can be sensitive.

Both reporters replace lone surrogates with U+FFFD in span names, string attributes, string-list elements, event text and status messages before calling the tracer. Valid supplementary characters, the source JSONL and escaped surrogates in JSON-text attributes stay unchanged.

Attribute keys must be lossless UTF-8 text. The reporter refuses an unencodable label key, scorer name or recorded key and does not publish partial completion attributes for an invalid scorer. It also refuses an empty recorded key or the literal recorded key `__proto__` because the JavaScript SDK would drop them. See the [shared text and key rules](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md#opentelemetry-export).

Not built: config contents, run-level usage and cost, cached and reasoning tokens, and trial metrics. Keep JSONL for these facts.

### SDK limits

Export depends on the app's SDK limits. Default SDKs retain only 128 events and 128 span attributes. Extra logs, checks, labels or score attributes can be dropped without a reporter error. The reporter does not bypass limits or flush the provider.

For example, pass `spanLimits: { eventCountLimit: 1000, attributeCountLimit: 1024, attributePerEventCountLimit: 4 }` to `BasicTracerProvider` in the exporter setup below. This retains core's 1000 logs per trial. Increase `eventCountLimit` if the app has more than 1000 checks. Size `attributeCountLimit` for run labels, two attributes per scorer, recorded attributes and reporter metadata; 1024 is an example, not an unlimited setting. Include any extra app instrumentation. The app must flush or shut down its provider.

## Send to Datadog LLM Observability

Set `genAi: true`. Run and case spans get `gen_ai.operation.name=unknown`; trial spans get `invoke_agent`, optional `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, and error `error.type`. `_dd.ml_obs.metadata` contains `eval`, `run_id`, and `labels`; case metadata adds `case_id` and `outcome`, trial metadata adds `case_id`, `trial`, `outcome`, `scores`, and optional `task_trace_id`; run metadata adds `ok` and optional `stopped_by`.

Configure the SDK's OTLP exporter for `http/protobuf`, the Datadog site endpoint, headers `dd-api-key=<API key>,dd-otlp-source=llmobs`, and resource `service.name` (the Datadog `ml_app`). Flush the provider on shutdown. Scores need Datadog's external evaluations API to appear as evaluations; trial spans contain no input, output, model, or cost. Live task SDK spans may use another trace because the trial span is not made active; recorded spans are children. Datadog behavior was checked against documentation, not a live account.

## Send to Langfuse

Use Langfuse's [OTLP/HTTP endpoint and Basic auth](https://langfuse.com/integrations/native/opentelemetry). The username is your project's public key; the password is its secret key. The trace endpoint is `<Langfuse base URL>/api/public/otel/v1/traces`, not the base OTLP endpoint. For local Langfuse, the base URL is `http://localhost:3000`; for Cloud EU it is `https://cloud.langfuse.com` (not verified). Use your region's base URL.

Install the official OpenTelemetry SDK and HTTP/protobuf exporter in your app:

```sh
npm install --save-dev @opentelemetry/sdk-trace-base@2.12.1 @opentelemetry/exporter-trace-otlp-proto@0.223.2
```

```ts
import { Buffer } from 'node:buffer';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { runEval } from '@trialkit/core';
import { otelReporter } from '@trialkit/report-otel';

const publicKey = process.env['LANGFUSE_PUBLIC_KEY'];
const secretKey = process.env['LANGFUSE_SECRET_KEY'];
if (!publicKey || !secretKey) throw new Error('Set both Langfuse project keys');
const auth = Buffer.from(`${publicKey}:${secretKey}`).toString('base64');
const provider = new BasicTracerProvider({
  spanProcessors: [
    new BatchSpanProcessor(
      new OTLPTraceExporter({
        url: 'http://localhost:3000/api/public/otel/v1/traces',
        headers: { Authorization: `Basic ${auth}`, 'x-langfuse-ingestion-version': '4' },
      }),
    ),
  ],
});
const tracer = provider.getTracer('my-evals');
try {
  await runEval(definition, { reporters: [otelReporter({ tracer })] });
} finally {
  await provider.shutdown();
}
```

- The app passes its tracer directly; no global provider registration is needed. The ingestion-version header selects Langfuse v4's real-time ingestion. With no active parent span, the run names the trace `trialkit.run <eval name>`; otherwise it is a child observation in the active root span's trace. Cases and trials are descendants of the run.
- Outcomes and scores are observation metadata, not Langfuse scores or experiment results. The [official mapping](https://langfuse.com/integrations/native/opentelemetry#metadata-mapping) puts unmapped attributes at `metadata.attributes['trialkit.outcome']` and `metadata.attributes['trialkit.score.exact.value']` (not verified). Request `fields=metadata` from the v2 observations API; its default response omits metadata. Our local Langfuse 4.86.0 v2 API instead returned flattened keys: `metadata['attributes.trialkit.outcome']` and `metadata['attributes.trialkit.score.exact.value']`.
- `genAi: true` is not required for ingestion. It adds Datadog-oriented attributes, not model inputs or outputs. For Langfuse's generation views, instrument the actual model calls with Langfuse or mapped GenAI/OpenInference attributes. The reporter does not supply generation input, output, model or cost; it does not turn trialkit scores into Langfuse scores.

## Send to Arize Phoenix

Use Phoenix's [OTLP/HTTP protobuf exporter](https://arize.com/docs/phoenix/tracing/concepts-tracing/otel-openinference/exporter). Self-hosted Phoenix listens on `http://localhost:6006/v1/traces`, not port 4318. For an authenticated instance, create a system API key in [Settings → API Keys](https://arize.com/docs/phoenix/self-hosting/features/authentication) and set `PHOENIX_API_KEY` in your app. The example sets `Authorization: Bearer <Phoenix API key>` only when the key is set. For [Phoenix Cloud](https://arize.com/docs/phoenix/integrations/platforms/truefoundry/truefoundry-tracing), replace the URL with `https://app.phoenix.arize.com/s/<your-space-name>/v1/traces` and use your cloud key (not verified). For a localhost-only instance started with `PHOENIX_ENABLE_AUTH=false`, leave `PHOENIX_API_KEY` unset; do not expose that instance to a network. For unauthenticated Phoenix, also unset `OTEL_EXPORTER_OTLP_HEADERS` and `OTEL_EXPORTER_OTLP_TRACES_HEADERS`: exporters inherit these headers, which can contain another backend's credentials.

Use the OpenTelemetry packages installed above:

```ts
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { runEval } from '@trialkit/core';
import { otelReporter } from '@trialkit/report-otel';

const apiKey = process.env['PHOENIX_API_KEY'];
const provider = new BasicTracerProvider({
  spanProcessors: [
    new BatchSpanProcessor(
      new OTLPTraceExporter({
        url: 'http://localhost:6006/v1/traces',
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      }),
    ),
  ],
});
const tracer = provider.getTracer('my-evals');
try {
  await runEval(definition, { reporters: [otelReporter({ tracer })] });
} finally {
  await provider.shutdown();
}
```

- Open the `default` project. The trace tree contains `trialkit.run`, `trialkit.case` and `trialkit.trial` spans. Trial outcomes and scores remain custom `trialkit.*` attributes in span details, not Phoenix evaluations. To select another project, set the provider's resource attribute `openinference.project.name`.
- `genAi: true` is not required and does not add OpenInference attributes. For Phoenix's [LLM views](https://arize.com/docs/phoenix/tracing/concepts-tracing/otel-openinference/span-kinds), instrument actual model spans with `openinference.span.kind=LLM`, `llm.model_name`, `input.value`, `output.value` and `llm.token_count.*`. Recorded span attributes are preserved; the reporter does not translate them to OpenInference.
- The run, case and trial spans have no OpenInference kind or input/output. They do not populate LLM prompt, response, model, token or cost fields. Live SDK spans are not automatically children of the trial; recorded spans are.
