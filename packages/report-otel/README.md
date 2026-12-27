# @evalmany/report-otel

Export run, case, trial, and recorded agent spans through an OpenTelemetry tracer. The reporter never registers a provider.

## Install

```sh
npm install --save-dev @evalmany/report-otel @evalmany/core @opentelemetry/api
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peers: `@evalmany/core` and `@opentelemetry/api` `^1.0.0`; no other dependencies. CI tests the API floor.

Pass a tracer from a provider configured with an exporter, or register such a provider in your app and use the default tracer as below. The app owns provider flushing and shutdown.

## Example

```ts
import { runEval } from '@evalmany/core';
import { otelReporter } from '@evalmany/report-otel';
import { evaluation } from './evaluation.ts'; // your app's eval definition

await runEval(evaluation, { reporters: [otelReporter()] });
```

- In a runner suite, `reporters` replaces the default file; add `jsonlFile({ dir: 'eval-results' })` if needed.
- You can share reporters across runs. A tracer error disables that reporter for the run and appears in `RunResult.reporterErrors`. The reporter tries to end that run's open spans with `ERROR` status. The provider exports the spans.
- `genAi: true` adds Datadog LLM Observability attributes without removing `evalmany.*`.

## Reference

Exports: `otelReporter(options?)`, `OtelReporterOptions`, `OtelTracer`, `OtelSpan`, `OtelSpanOptions`. Custom tracers provide `startSpan`; spans provide `spanContext`, `setAttribute`, `setStatus`, `addEvent`, and `end`. `OtelSpanOptions` accepts optional `startTime` and `attributes`; times are `Date` or `[seconds, nanoseconds]`.

| Option   | Default                                    | Meaning                                  |
| -------- | ------------------------------------------ | ---------------------------------------- |
| `tracer` | `trace.getTracer('@evalmany/report-otel')` | Tracer with `startSpan`.                 |
| `genAi`  | `false`                                    | Add Datadog-compatible GenAI attributes. |

At runtime, `null` or `undefined` uses the option's default. Otherwise, a tracer without `startSpan` or a non-boolean `genAi` throws `TypeError` at creation.

## Spans

| Span                            | Parent         | Attributes                                                                                                                                                                    |
| ------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `evalmany.run <eval name>`      | Active context | `evalmany.eval`, `evalmany.run_id`, `evalmany.dataset.hash`, `evalmany.label.<key>`, `evalmany.ok`, optional `evalmany.stopped_by` and `evalmany.config_hash`.                |
| `evalmany.case <case id>`       | Run            | `evalmany.case_id`, `evalmany.outcome`.                                                                                                                                       |
| `evalmany.trial <case id> #<n>` | Case           | `evalmany.case_id`, `evalmany.trial`, `evalmany.outcome`, `evalmany.score.<name>.value` / `.pass`, optional `evalmany.tokens.input` / `.output` and `evalmany.task_trace_id`. |

- **Span hierarchy and timestamps:**
  - Event times set span start and end. A time is an [RFC 3339 time with `Z` or an offset](https://github.com/evalmany/evalmany/blob/main/spec/run-files.md#event-times); a completion dated before its start ends the span at its start.
  - Event times truncate to whole milliseconds; recorded relative offsets keep nanosecond precision.
  - The reporter rejects event, span, or log timestamps outside OTLP's unsigned 64-bit nanosecond range (including nonfinite offsets in history). Event times that are no time close open spans at their own start times with `ERROR` status.
  - A case skipped before starting gets a zero-duration case span at completion time with `evalmany.reason` (when recorded) and no trial span.
  - A skipped open trial ends at `CaseCompleted` with outcome `skip`. It keeps `skip` in both outcome attributes even when earlier trials decided the case. The case span keeps that verdict, and the reporter invents no score or trial completion.
  - Recorded `TrialCompleted.spans` become trial descendants using recorded parent IDs (missing parents attach to the trial). Parents start first and children end first.
  - Recorded span offsets count milliseconds from trial start with nanosecond precision. Absent starts use trial start, absent ends use the later of trial completion and start, and ends before starts clamp.
- **Attributes and events:**
  - `CheckCompleted` adds an `evalmany.check` event on the run span with `evalmany.check.name`, `.outcome`, and optional `.value` and `.reason`.
  - An errored trial gets `ERROR` status and the error message. A completed case gets `ERROR` status when its final outcome is `error`. A successful retry can leave the case status unset.
  - Omitted or `null` trial usage and token counts emit no token attributes; reported zeros emit `0`.
  - Each valid `evalmany.log.v1` attachment adds an `evalmany.log` event on its trial span at the recorded offset. Attributes are `evalmany.log.sequence`, `evalmany.log.message`, and optional JSON text `evalmany.log.data`. Logs before a skip stay on the trial span; no OpenTelemetry logging provider is needed.
  - On recorded spans, primitive attributes and homogeneous primitive arrays stay native attributes; objects, mixed arrays, and `null` become JSON text. Captured messages and tool data can be sensitive.
- **Limits and redaction:**
  - The reporter replaces lone surrogates with U+FFFD in span names, string attributes, string-list elements, event text, and status messages before calling the tracer. Valid supplementary characters, source JSONL, and escaped surrogates in JSON text stay unchanged.
  - Attribute keys must be lossless UTF-8 text. The reporter rejects unencodable label keys, scorer names, or recorded keys, and emits no partial completion attributes for an invalid scorer.
  - It also rejects empty recorded keys and the literal key `__proto__`, because the JavaScript SDK drops them. See [shared text and key rules](https://github.com/evalmany/evalmany/blob/main/spec/reporters.md#opentelemetry-export).
  - **Not built:** config contents, run-level usage and cost, cached and reasoning tokens, and trial metrics. Keep JSONL for these facts.

### SDK limits

- Default SDKs keep only 128 events and 128 span attributes. Extra logs, checks, labels, or score attributes drop silently without a reporter error.
- The reporter does not bypass SDK limits or flush the provider; your app must flush or shut down its provider.
- To retain core's 1000 logs per trial, pass `spanLimits: { eventCountLimit: 1000, attributeCountLimit: 1024, attributePerEventCountLimit: 4 }` to `BasicTracerProvider`.
- Increase `eventCountLimit` if your run has over 1000 checks.
- Size `attributeCountLimit` for run labels, two attributes per scorer, recorded attributes, reporter metadata, and extra app instrumentation (`1024` is an example, not unlimited).

## Send to Datadog LLM Observability

- **Enable attributes:** Set `genAi: true`. Run and case spans get `gen_ai.operation.name=unknown`. Trial spans get `invoke_agent`, optional `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens`, and `error.type` for a trial error with a name.
- **Metadata (`_dd.ml_obs.metadata`):** Run, case and trial spans include `eval`, `run_id`, and `labels`. Case spans add `case_id` and `outcome`; run spans add `ok` and optional `stopped_by`. The reporter adds no Datadog attributes to recorded descendants.
- **Trial metadata:** Trial spans add `case_id`, `trial`, `outcome`, `scores` (on completed trials; omitted on trials closed by `ctx.skip()`), and optional `task_trace_id`.
- **Exporter setup:** Configure the OTLP exporter for `http/protobuf`, your Datadog site endpoint, headers `dd-api-key=<API key>,dd-otlp-source=llmobs`, and resource `service.name` (the Datadog `ml_app`). Flush the provider on shutdown.
- **Limitations:** Scores need Datadog's external evaluations API to appear as evaluations; trial spans carry no input, output, model, or cost. Live task SDK spans may use another trace because the trial span is not active, though recorded spans stay children.
- We checked Datadog behavior against documentation, not a live account.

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
import { runEval } from '@evalmany/core';
import { otelReporter } from '@evalmany/report-otel';
import { evaluation } from './evaluation.ts'; // your app's eval definition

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
  await runEval(evaluation, { reporters: [otelReporter({ tracer })] });
} finally {
  await provider.shutdown();
}
```

- **Trace structure:** Passing a tracer needs no global provider registration. The `x-langfuse-ingestion-version: 4` header selects real-time ingestion. With no active parent span, the run names the trace `evalmany.run <eval name>`. Otherwise it nests under the active root span, with cases and trials as descendants.
- **Metadata mapping:** Outcomes and scores appear as observation metadata, not Langfuse scores or experiment results. The [official mapping](https://langfuse.com/integrations/native/opentelemetry#metadata-mapping) places unmapped attributes at `metadata.attributes['evalmany.outcome']` and `metadata.attributes['evalmany.score.exact.value']` (not verified).
- **Querying metadata:** Pass `fields=metadata` to the v2 observations API, because its default response omits metadata. Our local Langfuse 4.86.0 v2 API returned flattened keys: `metadata['attributes.evalmany.outcome']` and `metadata['attributes.evalmany.score.exact.value']`.
- **GenAI attributes:** `genAi: true` is not required for ingestion; it adds Datadog-oriented attributes, not model inputs or outputs. Instrument actual model calls with Langfuse or mapped GenAI/OpenInference attributes for generation views. The reporter does not populate generation input, output, model, or cost, and does not turn evalmany scores into Langfuse scores.

## Send to Arize Phoenix

Use Phoenix's [OTLP/HTTP protobuf exporter](https://arize.com/docs/phoenix/tracing/concepts-tracing/otel-openinference/exporter):

- **Endpoints:** self-hosted Phoenix listens on `http://localhost:6006/v1/traces` (not port 4318). [Phoenix Cloud](https://arize.com/docs/phoenix/integrations/platforms/truefoundry/truefoundry-tracing) uses `https://app.phoenix.arize.com/s/<your-space-name>/v1/traces` (not verified).
- **Auth:** create a system API key in [Settings → API Keys](https://arize.com/docs/phoenix/self-hosting/features/authentication) and pass `Authorization: Bearer <key>` via `PHOENIX_API_KEY`.
- **Unauthenticated localhost (`PHOENIX_ENABLE_AUTH=false`):** leave `PHOENIX_API_KEY` unset, do not expose the instance to a network, and unset `OTEL_EXPORTER_OTLP_HEADERS` / `OTEL_EXPORTER_OTLP_TRACES_HEADERS` so exporters do not leak inherited credentials from another backend.

Use the OpenTelemetry packages installed above:

```ts
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { runEval } from '@evalmany/core';
import { otelReporter } from '@evalmany/report-otel';
import { evaluation } from './evaluation.ts'; // your app's eval definition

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
  await runEval(evaluation, { reporters: [otelReporter({ tracer })] });
} finally {
  await provider.shutdown();
}
```

- **Project and spans:** Open the `default` project to see `evalmany.run`, `evalmany.case`, and `evalmany.trial` spans. Outcomes and scores remain custom `evalmany.*` attributes, not Phoenix evaluations. Set resource attribute `openinference.project.name` to select another project.
- **LLM views:** `genAi: true` is optional and adds no OpenInference attributes. For Phoenix [LLM views](https://arize.com/docs/phoenix/tracing/concepts-tracing/otel-openinference/span-kinds), instrument actual model spans with `openinference.span.kind=LLM`, `llm.model_name`, `input.value`, `output.value`, and `llm.token_count.*`.
- **Unmapped fields:** Recorded spans keep their attributes without translation to OpenInference. Run, case, and trial spans omit OpenInference kind, prompt, response, model, token, and cost fields. Live SDK spans are not automatic trial children, though recorded spans are.
