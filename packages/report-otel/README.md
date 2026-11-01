# @trialkit/report-otel

OpenTelemetry reporter for trialkit. It writes one span per run, per case and per trial, through the tracer provider that the app already registered. It never registers a provider.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/report-otel @trialkit/core @opentelemetry/api
```

`@trialkit/core` and `@opentelemetry/api` are peer dependencies. This package has no runtime dependencies. Node.js 22.12 or later (`engines.node` is `>=22.12`). The app must register its own tracer provider, or no spans are exported.

## API

### `otelReporter(options?)`

Returns a `Reporter` from `@trialkit/core`. Pass it to `reporters` of `runEval` or `startRun`.

```ts
import { trace } from '@opentelemetry/api';
import { otelReporter } from '@trialkit/report-otel';
import { runEval } from '@trialkit/core';

await runEval(definition, { reporters: [otelReporter()] });
```

Options:

| Option   | Type     | Default                                    | Meaning                                                              |
| -------- | -------- | ------------------------------------------ | -------------------------------------------------------------------- |
| `tracer` | `Tracer` | `trace.getTracer('@trialkit/report-otel')` | Tracer that creates the spans. Any object with a `startSpan` method. |

The option is checked when the reporter is created. A value without `startSpan` throws a `TypeError`.

## Spans

| Span name                       | Parent                | Start               | End                   |
| ------------------------------- | --------------------- | ------------------- | --------------------- |
| `trialkit.run <eval name>`      | none (active context) | `RunStarted.time`   | `RunCompleted.time`   |
| `trialkit.case <case id>`       | run                   | `CaseStarted.time`  | `CaseCompleted.time`  |
| `trialkit.trial <case id> #<n>` | case                  | `TrialStarted.time` | `TrialCompleted.time` |

Each run keeps its own spans, keyed by `runId`. Two runs that share the reporter never mix.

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

- `trialkit.case_id`, `trialkit.attempt`
- `trialkit.outcome` when the trial completes
- `trialkit.score.<name>.value` and `trialkit.score.<name>.pass` for each score
- `trialkit.tokens.input` and `trialkit.tokens.output` when the trial has usage
- `trialkit.subject_trace_id` when the trial has a `traceId`

### Check results

Each `CheckCompleted` event adds a span event `trialkit.check` to the run span. The event has the attributes `trialkit.check.name`, `trialkit.check.outcome`, and, when set, `trialkit.check.value` and `trialkit.check.reason`.

### Errors

A trial that ends in `error` sets its span status to ERROR, with the error message. Its case span gets the same status, with the message of the first errored trial of that case.

A subject that calls `ctx.skip` ends its trial without `TrialCompleted`; the reporter ends that trial span at `CaseCompleted`, with `trialkit.outcome` `skip`. The reporter has no `close()`: every span ends at its own event.

## Notes

- Span times come from the event `time` values, not from the clock.
- The reporter does not catch errors from the tracer. Core records a reporter error and sends no more events to that reporter for the run.
