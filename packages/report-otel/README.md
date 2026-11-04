# @trialkit/report-otel

A trialkit reporter for OpenTelemetry. It writes one span per run, per case and per trial, through the tracer provider that your app already registered. It never registers a provider.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/report-otel @trialkit/core @opentelemetry/api
```

- `@trialkit/core` and `@opentelemetry/api` are peer dependencies. This package has no runtime dependencies.
- Node.js 22.23.4 or later.
- The app must register its own tracer provider, or no spans are exported.

## API

### `otelReporter(options?)`

Returns a `Reporter` from `@trialkit/core`. Pass it to the `reporters` option of `runEval`, `startRun`, `describeEval` or `evalSuite`. In a suite, that option replaces the default file, so also keep `jsonlFile({ dir: 'eval-results' })` from `@trialkit/core/node` in the list.

```ts
import { trace } from '@opentelemetry/api';
import { otelReporter } from '@trialkit/report-otel';
import { runEval } from '@trialkit/core';

await runEval(definition, { reporters: [otelReporter()] });
```

Options:

| Option   | Type      | Default                                    | Meaning                                                                                                                                |
| -------- | --------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| `tracer` | `Tracer`  | `trace.getTracer('@trialkit/report-otel')` | Tracer that creates the spans. Any object with a `startSpan` method.                                                                   |
| `genAi`  | `boolean` | `false`                                    | Adds the attributes that Datadog LLM Observability needs. See [Send to Datadog LLM Observability](#send-to-datadog-llm-observability). |

The reporter checks the options when you create it. A `tracer` without `startSpan`, and a `genAi` that is not a boolean, throw a `TypeError`.

Custom tracers implement `OtelTracer`, `OtelSpanOptions` and `OtelSpan`. Start and end times can be `Date` or `[seconds, nanoseconds]`.

## Spans

| Span name                       | Parent                | Start               | End                   |
| ------------------------------- | --------------------- | ------------------- | --------------------- |
| `trialkit.run <eval name>`      | none (active context) | `RunStarted.time`   | `RunCompleted.time`   |
| `trialkit.case <case id>`       | run                   | `CaseStarted.time`  | `CaseCompleted.time`  |
| `trialkit.trial <case id> #<n>` | case                  | `TrialStarted.time` | `TrialCompleted.time` |

Each run keeps its own spans, keyed by `runId`. Two runs that share the reporter never mix. Finished spans in `TrialCompleted.spans` become children of the trial span. Their recorded parent ids determine their nested OTel parent spans. A parent id that matches no recorded span, which a validated trial cannot produce but an older file might, is attached to the trial span and does not throw. The reporter starts parents first and ends children first.

An offset is relative to `TrialStarted.time`, in milliseconds. A missing `start` uses the trial start. A missing `end` uses the later of the trial completion and the chosen start; missing offsets are not measured durations. Recorded `ok` and `error` become OTel OK and ERROR. Primitive values and arrays of one primitive type stay as OTel attributes; objects, mixed arrays and `null` are JSON text. This export does not require `genAi: true`. Captured messages, tool arguments and results may contain sensitive data.

Fractional offsets retain nanosecond precision. The reporter adds them separately from epoch milliseconds to avoid rounding away small durations.

For an older file with `end < start`, the reporter clamps the end to the chosen start. It does not pass a negative duration to the tracer.

### Attributes

Run span:

- `trialkit.eval`, `trialkit.run_id`, `trialkit.dataset.hash`
- `trialkit.label.<key>` for each run label
- `trialkit.ok` when the run completes
- `trialkit.stopped_by` when the run stopped early: `tokenBudget`, `signal` or `error`. It is set only then.

Case span:

- `trialkit.case_id`
- `trialkit.outcome` when the case completes

Trial span:

- `trialkit.case_id`, `trialkit.trial`
- `trialkit.outcome` when the trial completes
- `trialkit.score.<name>.value` and `trialkit.score.<name>.pass` for each score
- `trialkit.tokens.input` and `trialkit.tokens.output` when the trial has usage
- `trialkit.task_trace_id` when the trial has a `traceId`

### Check results

Each `CheckCompleted` event adds a span event `trialkit.check` to the run span. The event has the attributes `trialkit.check.name`, `trialkit.check.outcome`, and, when set, `trialkit.check.value` and `trialkit.check.reason`.

### Errors

A trial that ends in `error` sets its span status to ERROR, with the error message. Its case span gets the same status, with the message of the first errored trial of that case.

A task that calls `ctx.skip` ends its trial without `TrialCompleted`. The reporter ends that trial span at `CaseCompleted`, with `trialkit.outcome` `skip`. The reporter has no `close()`: every span ends at its own event.

## Notes

- Span times come from the event `time` values, not from the clock.
- The reporter does not catch errors from the tracer. Core records a reporter error and sends no more events to that reporter for the run.

## Send to Datadog LLM Observability

Datadog LLM Observability drops every span that has no `gen_ai.*` attribute, and the whole trace when no span has one. Set `genAi: true` and every span passes that check. The `trialkit.*` attributes stay.

```ts
import { trace } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { runEval } from '@trialkit/core';
import { otelReporter } from '@trialkit/report-otel';

const exporter = new OTLPTraceExporter({
  url: 'https://otlp.datadoghq.com/v1/traces', // the endpoint of your Datadog site
  headers: { 'dd-api-key': process.env.DD_API_KEY ?? '', 'dd-otlp-source': 'llmobs' },
});
const provider = new BasicTracerProvider({ spanProcessors: [new BatchSpanProcessor(exporter)] });
trace.setGlobalTracerProvider(provider);

await runEval(definition, { reporters: [otelReporter({ genAi: true })] });
await provider.shutdown(); // flushes the spans that are still queued
```

- The exporter must send `http/protobuf` (`@opentelemetry/exporter-trace-otlp-proto`). Datadog does not accept `grpc`. With the environment variables of the OpenTelemetry SDK: `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=<endpoint>` and `OTEL_EXPORTER_OTLP_TRACES_HEADERS=dd-api-key=<key>,dd-otlp-source=llmobs`.
- `dd-otlp-source=llmobs` sends the spans to LLM Observability. `dd-api-key` must be an API key, not an application key.
- The endpoint depends on the Datadog site. Take it from [OTLP Traces Intake Endpoint](https://docs.datadoghq.com/opentelemetry/setup/otlp_ingest/traces.md). The example is the US1 endpoint.
- Datadog sets `ml_app` from the `service.name` of the resource of the root span. Set `service.name` in the resource of your tracer provider.

With `genAi: true` the reporter adds:

| Span             | Attributes                                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Run, case        | `gen_ai.operation.name` = `unknown` (Datadog shows a workflow)                                                                               |
| Trial            | `gen_ai.operation.name` = `invoke_agent` (Datadog shows an agent)                                                                            |
| Trial            | `gen_ai.usage.input_tokens` and `gen_ai.usage.output_tokens` when the trial has usage, the same values as `trialkit.tokens.*`                |
| Trial            | `error.type`, the error name, when the trial ends in `error`                                                                                 |
| Run, case, trial | `_dd.ml_obs.metadata`, a JSON object that Datadog merges into the span metadata, written when the span completes (a run: `ok`, `stopped_by`) |

The metadata of every span has `eval`, `run_id` and `labels`. A case adds `case_id` and `outcome`. A trial adds `case_id`, `trial`, `outcome`, `scores` (`{ <name>: { value, pass } }`) and, when set, `task_trace_id`.

Limits:

- Checked against the Datadog documentation of 2026-11-01, not against a live account. Whether Datadog keeps token counts on an `agent` span, and how it shows `unknown`, is not stated there.
- Scores are not read from span attributes. Datadog shows them as evaluations only when you send them with its external evaluations API.
- Trial spans carry no input, output, model or cost, because trialkit events do not have them.
- The reporter does not make the trial span active, so live SDK spans from the task may use another trace. Recorded `TrialCompleted.spans` are children of the trial span in its trace. When the task sets `ctx.traceId`, the trial span records it in `trialkit.task_trace_id`.
