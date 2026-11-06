# @trialkit/core

The engine of trialkit. It runs each case of an eval as repeated trials, decides the outcome of each case, evaluates set checks over the cases, and sends events to reporters. It also has the pass-rate statistics, the model port, reporters and utilities.

An eval is declared as a test or as a definition. Both forms make the same run and write the same record:

- The test form: `describeEval` in `@trialkit/vitest`, `@trialkit/jest` and `@trialkit/node-test`. Each test is a case.
- The definition form: `defineEval` with `runEval`, or with `evalSuite` in a runner.

Pre-release: nothing is published yet.

- No runtime dependencies.
- Runtime-neutral. The root entry and the `@trialkit/core/util` and `@trialkit/core/adapter` subpaths use only ECMAScript and web APIs. Code that uses the file system is in the `@trialkit/core/node` subpath.
- ESM and CommonJS builds, each with its own type declarations.
- Design: [docs/design.md](https://github.com/lzehrung/trialkit/blob/main/docs/design.md), sections 6, 7 and 11.

## Install

```sh
npm install --save-dev @trialkit/core
```

- Node.js 22.23.4 or later. The root entry also runs in Bun and Deno.
- TypeScript 5.4 or later, because the types use `NoInfer`. The types of the root entry and of each subpath resolve under `moduleResolution` `node10`, `node16`, `nodenext` and `bundler`.
- `@trialkit/core` is a peer dependency of every other trialkit package.

The root entry exports the definitions, the runner, the statistics, the model port, the reporters and the types:

```ts
import { defineEval, runEval } from '@trialkit/core';
```

The `@trialkit/core/node` subpath exports `jsonlFile`, `runFileOpener`, `readRuns`, `readCases` and `withDefaultReporters`, which use the file system:

```ts
import { jsonlFile, readCases, readRuns } from '@trialkit/core/node';
```

The `@trialkit/core/util` subpath exports helpers for trialkit packages and custom scorers (see [Utilities](#utilities)):

```ts
import { describeValue } from '@trialkit/core/util';
```

The `@trialkit/core/adapter` subpath has the part of a runner adapter that does not depend on the runner (see [Runner adapters](#runner-adapters)):

```ts
import { createSuite } from '@trialkit/core/adapter';
```

## Example

The primary form is a test. Each `it` of `describeEval` is one case, and its body runs as the trials of the case. This example uses Vitest. `@trialkit/jest` and `@trialkit/node-test` have the same function (see [Runner adapters](#runner-adapters)):

```ts
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';

const capitals: Record<string, string> = { France: 'Paris', Japan: 'Tokyo' };

describeEval(
  'capital-cities',
  { task: async (country: string) => capitals[country] ?? '', trials: 3, verdict: 'majority' },
  (it) => {
    it('france', async ({ run }) => {
      expect(await run('France')).toBe('Paris');
    });

    it('japan', { tags: ['regression'] }, async ({ run }) => {
      expect(await run('Japan')).toBe('Tokyo');
    });
  },
);
```

The same eval as a definition, which a script runs with `runEval` and a runner runs with `evalSuite`:

```ts
import { consoleReporter, defineEval, rate, runEval, type Scorer } from '@trialkit/core';

const capitals: Record<string, string> = { France: 'Paris', Japan: 'Tokyo' };

const exact: Scorer<string, string, string> = {
  name: 'exact',
  version: '1',
  score: ({ output, evalCase }) => {
    const pass = output === evalCase.expected;
    return { value: pass ? 1 : 0, pass };
  },
};

const definition = defineEval({
  name: 'capital-cities',
  dataset: {
    id: 'capitals-v1',
    cases: [
      { id: 'france', input: 'France', expected: 'Paris' },
      { id: 'japan', input: 'Japan', expected: 'Tokyo' },
    ],
  },
  task: async (country) => capitals[country] ?? '',
  scorers: [exact],
  checks: [rate({ name: 'pass rate' }).atLeast(0.9)],
});

const result = await runEval(definition, { reporters: [consoleReporter()] });
if (!result.summary.ok) process.exitCode = 1;
```

`runEval` resolves to a `RunResult`. `summary.ok` is `false` when a case or a check ended in `fail` or `error`, or when the token budget or the run signal stopped the run.

## Definitions

The test form uses the same `Task`, `TrialContext`, `Scorer`, `TrialPolicy` and `SetCheck`.

### `defineEval(definition)`

Returns the definition unchanged. It exists so that TypeScript infers the input and output types. It does not validate the definition. `startRun` and `runEval` validate it (see [Running and options](#running-and-options)).

The dataset and the task decide `I`, `O` and `E`. The `scorers` field uses `NoInfer`, so a scorer cannot widen them. A scorer that accepts any types (`Scorer<unknown, unknown, unknown>`, as a factory returns it when it does not know your types) fits a task that has no type annotations. A scorer for other types is a type error. This needs TypeScript 5.4 or later.

### `EvalDefinition<I, O, E>`

- `name: string`: the eval name, a non-empty string. It appears in the events and, in `@trialkit/vitest`, in the suite name. It is also the default dataset id.
- `dataset: Dataset<I, E>`: the cases, and an optional id.
- `task: Task<I, O>`: the function under test.
- `scorers: readonly Scorer<I, O, E>[]`: at least one scorer. Every case is scored by every scorer, and the scorers of one trial run at the same time. Each scorer needs a non-empty `name` and `version`, and the names must differ.
- `trials?`, `verdict?`, `earlyStop?` and `errorRetries?`: the fields of [`TrialPolicy`](#trialpolicy), at the top level of the definition. They say how many trials a case runs and how the verdict is reached. Default: one trial. A `policy` key throws `policy was removed: put trials at the top level`. A key that the definition does not have throws a `TypeError` that names it and the field that it is close to (`definition: "trial" is not a field of an eval definition; did you mean "trials"?`).
- `checks?: readonly SetCheck[]`: checks over the cases.

### `EvalCase<I, E>`

- `id: string`: a non-empty string, unique within the dataset.
- `input: I`: passed to the task.
- `expected?: E`: passed to the scorers as `evalCase.expected`.
- `tags?: readonly string[]`: an array of strings. `tag()` uses them, and the `CaseStarted` event records them.
- `metadata?: Record<string, string | number | boolean>`.
- `skip?: string`: the case does not run. Its outcome is `skip` with this reason.
- `xfail?: string`: the case is known to fail, for this reason. See [Outcomes](#outcomes).

### `Dataset<I, E>`

- `id?: string`: a non-empty string that names the dataset. Default: the eval name. A value of `undefined` or `null` takes the default too. The `RunStarted` event and `RunResult.datasetId` always have an id. It is not part of the dataset hash.
- `cases: readonly EvalCase<I, E>[]`: at least one case. An empty dataset makes `startRun` throw, because a run that ran nothing must not pass.

`startRun` hashes the dataset, and `RunResult.datasetHash` holds the hash. It is `sha256:<hex>` of the canonical JSON (sorted keys, ECMAScript number formatting, as in RFC 8785) of the `id`, `input`, `expected`, `tags`, `metadata`, `skip` and `xfail` of each case.

- A field that has no value is left out: an optional field (`expected`, `tags`, `metadata`, `skip` or `xfail`) that is `undefined` or `null`, and `tags` or `metadata` that are `[]` or `{}`. So a missing `expected` and `expected: null` give one hash, and so do missing `tags` and `tags: []`.
- Any other value counts, for example `expected: 0`, `false` or `[]`, and an `input` that is `null`. A changed `skip` or `xfail` mark changes the hash.
- The Python package leaves out the same fields, so a dataset has one hash in both languages, also a dataset that you read from JSON, where an absent field is often `null`.

`input`, `expected` and `metadata` must be JSON values (see [JSON values](#json-values)). A `Date` works, through `toJSON`. A `bigint`, `NaN`, `Map` or class instance makes `startRun` throw a `TypeError`. So does a value with more than 500 levels of arrays and objects.

### `Task<I, O>`

`(input: I, ctx: TrialContext) => O | Promise<O>`. It may return the output or a promise of it. It is usually a function that production code also calls. The `TrialContext` has these members:

- `caseId: string` and `trial: number`: the case id and the number of the trial, from 1. A trial that ends in `error` also gets a number.
- `signal: AbortSignal`: aborts when the run aborts, when the trial times out, and when the trial ends, whatever its outcome. Pass it to every call that can wait, for example `fetch`: work that outlives the trial then stops with it.
- `traceId?: string`: set it to link the trial to a trace in your tracing backend. The trial result records the value. It must be a string. Any other value, `null` included, makes the assignment throw a `TypeError` (`ctx.traceId must be a string, got <value>`). The task fails at that line, and the trial ends in `error`. Assign `undefined` to clear the value.
- `attach(name, value)`: records a named value on the trial, for example the raw response. Each call adds one attachment and emits an `Attachment` event. An `undefined` value is recorded as `null`. `name` must be a string: `ctx.attach: name must be a string, got <value>`. The value must be JSON (see [JSON values](#json-values)). A value that is not JSON makes the call throw a `TypeError` where the task calls it: `ctx.attach: the value of "<name>" must be JSON: <reason>`. Examples: `... must be JSON: NaN is not valid JSON`, `... must be JSON: a Map is not a JSON value`. The line of the task is in the stack of the error, and the trial ends in `error` unless the task catches it. So a reporter never meets such a value. Convert the value first, for example with `Object.fromEntries(map)`.
- `span(span: Span)`: validates and snapshots a finished span. See [Agent spans](#agent-spans).
- `spans: readonly Span[]`: a read-only view of the spans recorded so far. It is empty at the start of each trial.
- `addUsage({ inputTokens?, outputTokens?, cachedInputTokens?, reasoningTokens?, cost? })`: adds usage from one model call. Counts and cost must be finite and non-negative; counts are rounded, cost is USD and is not rounded. Unknown fields are ignored. An absent or `undefined` cost is unknown, not zero. The AI SDK v6 and v7 `result.totalUsage` can be passed directly, including their nested token details. Judges call it too.
- `metric(name, value)`: records a number on the trial, for example a latency. `value` must be finite. Otherwise the call throws a `RangeError`. A later call with the same name replaces the value. The numbers are in `TrialResult.metrics` and in `TrialCompleted.metrics`.
- `skip(reason): never`: throws a skip signal. When the counted trials of the case have not decided its verdict yet, the case ends with the outcome `skip` and this reason, and keeps the trials that ran. When they have decided it (possible with `earlyStop: false`), the case keeps that verdict, as with early stop. The tokens that the trial added with `addUsage` before the call still count toward `summary.usage` and `tokenBudget`. No `TrialCompleted` event records them, because the trial has no result.

After a trial ends (for example, it timed out), later calls to `attach`, `span`, `addUsage` and `metric`, and later assignments to `traceId`, do nothing. A late `span` call does not validate its input.

When a plain task returns its usage, `withUsage` records it without changing its output:

```ts
import { withUsage } from '@trialkit/core';

const measuredTask = withUsage(
  async (input: string) => ({ text: input, totalUsage: { inputTokens: 10, outputTokens: 2 } }),
  (result) => result.totalUsage,
);
```

You can also call `ctx.addUsage(result.totalUsage)` after `generateText` or after consuming a stream. Core adds task and scorer usage to `usage`. When a scorer reports usage, `usageBy.task` and `usageBy.scorers` show the split. An optional count or cost is absent from a total when a contributing call did not report it.

### Agent spans

Record the operations of an agent without changing its output. Core records data only: no OpenTelemetry API, SDK or global tracer is needed.

```ts
import { toolCalls, type TrialContext } from '@trialkit/core';

function recordLookup(ctx: TrialContext) {
  ctx.span({
    name: 'execute_tool lookup_order',
    spanId: 'lookup-1',
    attributes: {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'lookup_order',
      'gen_ai.tool.call.arguments': { id: '42' },
      'gen_ai.tool.call.result': { shipment: 'ship-7' },
    },
    status: 'ok',
  });
  return toolCalls(ctx.spans);
}
```

`Span` has `name`, `spanId`, `attributes: SpanAttributes` and `status: 'ok' | 'error'`. The optional `parentSpanId` names a span recorded earlier in the same trial. The optional `start` and `end` are finite, non-negative milliseconds since `TrialStarted`, with `start <= end`. A `null` or `undefined` optional field is omitted. The name is a non-empty string. Ids contain 1 to 64 Unicode code points and are unique within the trial. Record a parent before its children, even though each span is finished.

`SpanAttributes` is a read-only mapping of string keys to JSON values. Spans and nested attribute objects must be plain objects. Functions, class instances, cycles and non-finite numbers are refused. Keys cannot contain lone surrogates; string values can. The limit is 1000 spans, 1,048,576 compact UTF-8 bytes for the array, and 500 JSON levels for the complete event. Values inside `attributes` can use 496 levels. Invalid input throws a misuse-class `TypeError` without appending. The stored snapshot cannot change through the input or `ctx.spans`.

- `toolCalls(spans: readonly Span[]): ToolCall[]` selects `execute_tool` operations. Each result has `name`, `arguments`, `result`, `spanId` and the original zero-based `index`. Missing arguments or results, and missing or non-string tool names, become `null`. Only error spans have `error: true`.
- `modelCalls(spans: readonly Span[]): ModelCall[]` selects `chat` and `generate_content`. Each result has the span `name`, the request `model` (or `null`), `spanId` and `index`. Both projections keep record order. Other details remain at `spans[index]`.
- `TrialResult.spans` and `TrialCompleted.spans` are present only when at least one span was recorded. Spans do not add usage or spend the token budget; keep using `ctx.addUsage`. Captured arguments, results and messages can contain sensitive data. Record them only when you choose to.

`spansOf(result)` from `@trialkit/core/ai-sdk` converts the finished steps of AI SDK v6 and v7 `generateText` or `streamText` to spans. Await it after consuming a stream, then record the spans in order with `ctx.span`:

```ts
import { spansOf } from '@trialkit/core/ai-sdk';

for (const span of await spansOf(result)) ctx.span(span);
```

The converter records model metadata, token counts, finish reasons, assistant response parts, and tool calls and results that the steps expose. It does not infer request messages, missing tool results or timestamps. A v6 step's `response.messages` repeats earlier steps by object reference; only the new suffix is recorded. A v7 step's `response.messages` is that step alone. A result that is not a finished step list throws a misuse `TypeError` whose message starts with `spansOf:`. Content capture is opt-in through this call; recorded messages, arguments and results can contain sensitive data.

A missing step model produces a span named `chat` without model or provider attributes. Results with no matching `toolCallId` are ignored. Missing tool lists are empty; a present list that is not an array is refused. Missing or rejected `steps` raises a misuse `TypeError` that names `steps`.

#### OpenTelemetry import

`spansOf(readableSpans, { origin? })` from `@trialkit/core/otel` converts finished SDK spans that
your application collected explicitly. It has no OpenTelemetry runtime dependency and never reads a
global tracer, registers a processor, or installs an automatic hook. Keep this capture local to
development and CI; production tracing remains in the application's own provider and exporter
configuration.

CI checks imports from real OpenTelemetry JavaScript SDKs 2.0.0 and 2.12.0, including types, timestamps and JSON Lines recording.

```ts
import type { TrialContext } from '@trialkit/core';
import { spansOf, type ReadableSpan } from '@trialkit/core/otel';

const ended: ReadableSpan[] = [];
const testProcessor = {
  onStart() {},
  onEnd(span: ReadableSpan) {
    ended.push(span);
  },
  forceFlush() {
    return Promise.resolve();
  },
  shutdown() {
    return Promise.resolve();
  },
};

// Add testProcessor only to the TracerProvider that this test creates; do not register it globally.
async function recordAppCall(ctx: TrialContext) {
  const origin = Date.now();
  await appCall();
  for (const span of spansOf(ended, { origin })) ctx.span(span);
}
```

`origin` is an explicit epoch-millisecond trial origin. With it, imported `start` and `end` are
trial-relative milliseconds. Call `spansOf(ended)` with no options to omit both fields rather than
guess them. The importer requires one trace and completed spans, validates ids, times and status,
and orders collected parents before children. An external parent that was not collected is detached.
It ignores SDK resources, events and links.

It decodes JSON-encoded strings only for `gen_ai.input.messages`, `gen_ai.output.messages`,
`gen_ai.system_instructions`, `gen_ai.tool.definitions`, `gen_ai.tool.call.arguments`, and
`gen_ai.tool.call.result`. Malformed JSON and every other string attribute stay literal. Top-level
`undefined` attribute values are dropped. Imported messages, tool arguments and results can be
sensitive, so opt into capture only when you intend to record them.

### `Scorer<I, O, E>`

- `name: string` and `version: string`: both non-empty. Change `version` when the logic changes, so that old and new scores are not compared. The names of the scorers of one eval must differ, because reports key scores by name and version.
- `score({ evalCase, output, ctx, spans }): ScoreValue | Promise<ScoreValue>`. Core supplies `spans`, including an empty list. `ScoreArgs.spans` is optional so direct calls of a scorer remain valid.

`ScoreValue` has `value` (a number from 0 to 1), `pass` (a boolean), and optional `reason` (a string) and `data` (any JSON, see [JSON values](#json-values)). Core checks the result. A result that is not valid throws a `TypeError` that names the scorer: a `value` outside 0 to 1, a `pass` that is not a boolean, a `reason` that is not a string, a `data` that is not JSON, or a result that is not an object. For example: `scorer "judge" returned data NaN; it must be JSON: NaN is not valid JSON`. The trial then ends in `error`, because the event for it would not match the schema, and a reporter could not write it. A recorded score keeps only `value`, `pass`, `reason` and `data`, and adds the `name` and `version` of the scorer.

A scorer that throws is sorted by the rule of [Errors](#errors):

- A value about infrastructure (an HTTP 503 from a model call in your own scorer) ends the trial in `error`.
- A mistake in the dataset that the scorer finds, such as a missing `expected`, ends the trial in `error` when the scorer throws it with `misuseError` (see [Utilities](#utilities)).
- Any other value (a `TypeError` on an output of the wrong kind) is a score that does not pass: its `value` is 0, its `reason` is the message, and the trial fails. The other scorers of the trial still run.

The scorers of one trial run at the same time, after the task returned. When one scorer throws a value about infrastructure, the trial ends in `error` at once, and `ctx.signal` aborts. A sibling scorer that passes `ctx.signal` to its model call stops that call. A sibling that ignores the signal keeps running, but its later `ctx.addUsage`, `ctx.attach` and `ctx.metric` calls do nothing.

### `TrialPolicy`

`TrialPolicy` holds the trial fields. `EvalDefinition` and the options of `describeEval` have them at their top level, so a definition is `{ name, dataset, task, scorers, trials: 3, verdict: 'majority' }`. You can also keep them in one object and spread it (`...policy`). Each field is optional.

- `trials?: number`: the most trials that count toward the verdict. An integer of at least 1. Default: `1`.
- `verdict?: 'all' | 'majority' | { atLeast: number }`: how many counted trials must pass. `'all'` needs `trials` passes. `'majority'` needs more than half: `Math.floor(trials / 2) + 1` passes (2 of 2, 3 of 4). `{ atLeast: n }` needs `n` passes: `n` must be an integer from 1 to `trials`. Default: `'all'`.
- `earlyStop?: boolean`: stop when the remaining trials cannot change the verdict. Default: `true`.
- `errorRetries?: number`: extra trials for trials that end in `error`. They do not count toward `trials`. An integer of at least 0. Default: `0`. It retries only `error` trials, which are infrastructure problems (see [Errors](#errors)). A trial that ends in `fail` counts toward `trials` and is never retried.

A field that is missing, `undefined` or `null` takes its default, so `earlyStop: undefined` keeps early stop on. The `RunStarted` event records the fields after the defaults, under its `policy` key, and no other key. `startRun` throws a `TypeError` for an `earlyStop` that is not a boolean, because the event needs a boolean. It throws a `RangeError` for:

- a `verdict` that is not `'all'`, `'majority'` or `{ atLeast }`;
- an `atLeast` that is not an integer of at least 1;
- a verdict that needs more passes than there are `trials`.

### `SetCheck`

- `name: string`: a non-empty string. The names of the checks of one eval must differ.
- `where?: CasePredicate`: the cases that the check covers. Default: all cases. A case with `skip` in the dataset is never covered.
- `evaluate(results: readonly CaseResult[]): ScoreValue`: receives the covered cases whose outcome is `pass` or `fail`. It returns `value` (a finite number), `pass` (a boolean) and optional `reason` (a string) and `data`. Core checks the result as it checks the result of a scorer, but the `value` of a check is not limited to 0 to 1. A result that is not valid ends the check in `error`. See [Set checks](#set-checks).

`CasePredicate` is `(evalCase: EvalCase<unknown, unknown>) => boolean`. Core uses its result as a boolean, also for `filter`: a falsy result leaves the case out. A JavaScript predicate that returns `undefined` for "no" therefore works as expected.

## Running and options

### `runEval(definition, options?)`

Runs every case of the eval, then its set checks, and resolves to a `RunResult`.

- Validates `concurrency` (see below), then calls `startRun`.
- Runs the cases with a pool of `min(concurrency, cases)` workers. The trials of one case always run in sequence.
- Always finishes the run. When `filter` throws, the workers stop taking cases. The trials that still run get an aborted `ctx.signal` (its `reason` is the error), so that they do not outlive the run. The run emits `RunCompleted` and closes its reporters, and then `runEval` rethrows the error. A case that the abort ended is not recorded, and the summary of the run has `ok: false` and `stoppedBy: 'error'`.
- A set check whose `where` throws, or whose `evaluate` throws a value about infrastructure, does not make `runEval` throw: that check ends in `error`. Any other value that `evaluate` throws ends the check in `fail`.

### `startRun(definition, options?)`

Starts a run and resolves to a `Run`. It validates the definition and the options, hashes the dataset, and emits `RunStarted`. Runner adapters use it.

`Run<I, E>` has these members:

- `id: string`: the run id, a UUID.
- `runCase(evalCase, options?): Promise<CaseResult>`: runs one case and emits its events. Runner adapters call it once per test.
  - It throws when the run is finished (`run <id> is finished; start a new run`), and when a call for this case id started before (`case "<id>" already started in run <id>`), also when that case still runs.
  - It throws the error of `filter` too. The case then has no event and no result, and `finish()` gives `ok: false` and `stoppedBy: 'error'`.
  - `options.signal` aborts this case only: its running trial ends in `error`, and no new trial of the case starts. A case whose signal is aborted before it starts gets the outcome `skip` with the reason `case aborted`. The `signal` of the run applies to the case as well. An adapter passes the signal of its test.
- `finish(): Promise<RunResult>`: runs the set checks, emits `CheckCompleted` and `RunCompleted`, and closes the reporters. Calling it again returns the same promise. Cases that did not run are missing from `RunResult.cases`. A case that is still running starts no new trial after `finish()`, and its result is not recorded. Finishing without a case verdict gives `summary.ok: false`, even if no stop reason was set.

### `RunResult`

- `runId`, `evalName`, `datasetId` and `datasetHash`.
- `cases: CaseResult[]`, in dataset order.
- `checks: CheckResult[]`, in the order of `EvalDefinition.checks`.
- `summary: RunSummary`:
  - `cases` and `checks`: the count of each outcome.
  - `ok`: whether a script can trust the run (`process.exitCode = result.summary.ok ? 0 : 1`). It is `false` when a case or a check ended in `fail` or `error`, or when the run stopped early (`stoppedBy`). It is also `false` when no case ran to a verdict (`pass`, `fail`, `xfail` or `xpass`): this includes `startRun(...).finish()` without `runCase`, as well as a run in which every case skipped. A selected subset can still be `ok` if one of its cases reached a verdict; unselected cases alone do not stop the run. `ok` is also `false` when a set check skipped and a case without a skip mark skipped while it ran (`ctx.skip`, `filter`, the budget).
  - `durationMs`.
  - `usage`: all task and scorer usage, including usage added before `ctx.skip`. `usageBy` is present when a scorer reported usage and separates task from scorer totals. Optional counts and cost are absent when unknown.
  - `stoppedBy?`: why the run stopped early. `'tokenBudget'`: the token budget kept work from starting. `'runTimeout'`: the whole-run deadline stopped work. `'maxErrors'`: the error-trial limit stopped work. `'signal'`: the run signal kept work from starting. `'error'`: `filter` threw. The first cause wins, and the field is set only when the cause changed what ran.
- `reporterErrors: ErrorInfo[]`: errors that reporters threw. They never change an outcome.

### `StartRunOptions`

Every option is optional. An option that is `undefined` counts as not given.

- `trialTimeoutMs?: number`: aborts a trial that takes longer. The trial ends in `error` with the message `trial timed out after <n> ms`, also when the task ignores the signal. An integer from 1 to 2147483647. Default: `120000` (2 minutes), so that a hung provider cannot hang a run. Set a larger value for a slow task.
- `runTimeoutMs?: number`: a deadline for case execution across the whole run, starting at `RunStarted`. An integer from 1 to 2147483647. Default: off. It aborts running trials and prevents new trials. Cases not started skip with `run timed out after <n> ms`. The timer ends before set checks and reporter closing.
- `maxErrors?: number`: a positive integer. Default: off. It counts trials that ended in `error`, including retries. At the limit it aborts in-flight trials and prevents new work. Cases not started skip with `error limit of <n> reached`. A limit reached on the last error does not set `stoppedBy` unless it stopped work.
- `reporters?: readonly Reporter[]`: receive the events. Default: none.
- `filter?: CasePredicate`: a case that does not match gets the outcome `skip` with the reason `filtered out`. Core uses the result as a boolean. When `filter` throws, the case does not run and has no event, `runCase` throws the error, and `summary.stoppedBy` is `'error'`.
- `signal?: AbortSignal`: aborts the run. Running trials end in `error`. Cases that have not started get the outcome `skip` with the reason `run aborted`. When the signal kept a case or a trial from starting, `summary.stoppedBy` is `'signal'`, and `summary.ok` is `false`. A run that did not run everything is not a pass. Nothing changes when the signal aborts after every case has its verdict, or for a case that a `skip` mark or `filter` skips anyway. It must be an `AbortSignal`, not an `AbortController`.
- `labels?: Record<string, string>`: free-form labels, for example the git commit or the environment. Each value must be a string. They appear in `RunStarted`. Default: `{}`.
- `config?: Record<string, unknown>`: the configuration under test, as a JSON object: for example the model, the effort, the system prompt, the first prompt and the response schema. `RunStarted` records it with its hash (see [The config of a run](#the-config-of-a-run)). Default: none, and `undefined` is none.
- `partialChecks?: 'skip' | 'fail'`: the outcome of a set check when some of its covered cases did not run. Default: `'skip'`. Any other value makes `startRun` throw a `RangeError`. See [Set checks](#set-checks).
- `tokenBudget?: number`: a positive integer. It stops the run when its trials have used this many tokens: input plus output, from `ctx.addUsage`, also in a trial that ends in `ctx.skip`. Trials that are running finish, and no new trial starts. A case that has no verdict then ends in `skip`: `token budget of <n> reached`, or `token budget of <n> reached before the verdict` for a case that had started. `summary.stoppedBy` is `'tokenBudget'`, and `summary.ok` is `false`. A run whose last trial uses the budget up exactly, with every case decided, is complete: no `stoppedBy`.

Both guards preserve a decided verdict. A case that needs another trial but is stopped by a guard skips with `<cause> before the verdict`, unless it already used its error retries. Partial set checks follow `partialChecks`. A guard that stops work sets `summary.ok: false`; `compare` and adapter closing hooks fail on `stoppedBy`.


### The config of a run

Your LLM settings live where you keep them: in code, in a file, in a database or in a prompt registry. The `config` option records which settings a run tested, so `trialkit report --by config` can group runs by config, and `trialkit compare` can show what changed.

```ts
evalSuite(triageEval, {
  name: 'triage [prod]',
  labels: { model },
  config: { model: 'gpt-5-mini', effort: 'low', systemPrompt },
});
```

- `startRun`, `runEval`, `evalSuite` and `describeEval` take the option. It must be a plain object of JSON values, with at most 499 levels (see [JSON values](#json-values)). Inside it, a `Date` becomes its ISO text, and a member that is `undefined` is left out. `{}` is a config.
- `RunStarted.config` is a JSON copy in your key order, made when the run starts: a later change of your object does not change the record. `RunStarted.configHash` is `sha256:` and the SHA-256 of the canonical JSON of the copy, as for the dataset hash, so the key order never changes it. The Python package gives the same hash (`spec/fixtures/config-hash.json`). `RunResult` has no config field: read `RunStarted`.
- trialkit never stores, edits or applies a config: the task reads its own settings. Keep API keys and other secrets out of `config`, because the record holds it.

### `RunOptions`

`RunOptions` extends `StartRunOptions` with:

- `concurrency?: number`: the number of cases that run at the same time. An integer of at least 1, or `Infinity`. Default: `1`. `startRun` does not read this option.

### Validation

`startRun` (and so `runEval`) throws before the run starts when:

- The eval name, the dataset id (when the dataset has one) or a case id is not a non-empty string. It throws a `TypeError`: `name must be a non-empty string, got <value>` (or `dataset.id`, or `dataset.cases[<i>].id`). A dataset with no id has the eval name as its id.
- `scorers` is empty. It throws a `TypeError`: `eval "<name>" needs at least one scorer`.
- A scorer has no `name` or no `version`, or one of them is an empty string. It throws a `TypeError`: `scorers[<i>].name must be a non-empty string, got <value>` (or `.version`). A set check without a `name` throws the same error for `checks[<i>].name`.
- Two scorers have the same name. It throws a `TypeError`: `two scorers are named "<name>"; give each a name`. Two set checks with one name throw the same error, with `checks`. Reports key scores and checks by name, so equal names would merge.
- The dataset has no case. It throws a `TypeError`: `dataset "<id>" has no cases` (`<id>` is the dataset id, or the eval name when the dataset has no id). An eval that ran nothing must not pass.
- Two cases have the same id. It throws a `TypeError`: `dataset "<id>" has two cases with id "<id>"`.
- A case has `tags` that are not an array of strings. It throws a `TypeError`: `dataset.cases[<i>].tags must be an array of strings, got <value>`.
- A case has a `skip` or `xfail` mark that is not a non-empty string, for example `false`, `0` or `''`: such a mark would skip the case or hide its failure. It throws a `TypeError`: `dataset.cases[<i>].xfail must be a non-empty string, got false`. In the test form: `it("<name>"): xfail must be a non-empty string, got false`. A `tags`, `metadata`, `skip` or `xfail` that is `null`, as in a dataset from JSON, is not given.
- `labels` is not an object, or one of its values is not a string. It throws a `TypeError`: `labels.<key> must be a string, got <value>`.
- `config` is not a plain object of JSON values. It throws a `TypeError`: `config must be a JSON object, got <value>` (for `null`, an array, a string, a `Date` or a class instance), or `config must be JSON: <reason>` with a reason of [JSON values](#json-values). `evalSuite` and `describeEval` throw it when you declare the suite.
- `trials` is not an integer of at least 1, `errorRetries` is not an integer of at least 0, `verdict` is not `'all'`, `'majority'` or `{ atLeast: n }`, `atLeast` is not an integer of at least 1, or the verdict needs more passes than there are `trials`. It throws a `RangeError`: `verdict.atLeast must be an integer >= 1, got 1.5`, or `verdict needs 4 passes, but there are 3 trials`.
- `earlyStop` is not a boolean. It throws a `TypeError`: `earlyStop must be a boolean, got <value>`.
- The definition has a key that is not one of its fields, or a `policy` key. It throws a `TypeError`: `definition: "trial" is not a field of an eval definition; did you mean "trials"?`, or `policy was removed: put trials at the top level`. The options of `startRun` and `runEval` are checked the same way: `runEval: "trials" is not an option; trials is a field of the definition`.
- `tokenBudget` or `trialTimeoutMs` is outside its range, or `partialChecks` is not `'skip'` or `'fail'`. It throws a `RangeError`.
- A case holds a value that is not JSON (see `Dataset` above). It throws a `TypeError` that names the first field: `dataset.cases[<i>].<field> must be a JSON value: <reason>`, for example `dataset.cases[2].input must be a JSON value: a string has a lone surrogate`. The reasons are in [JSON values](#json-values). `<field>` is the first of `id`, `input`, `expected`, `tags`, `metadata`, `skip` and `xfail` that is not JSON.
- `definition` is not an object (`definition must be an EvalDefinition, got <value>`), `task` is not a function, `scorers` or `checks` is not an array, a scorer has no `score` function, a set check has no `evaluate` function (or a `where` that is not a function), `dataset` is not an object, `dataset.cases` is not an array, a case is not an object, `reporters` is not an array of objects that have an `onEvent` function, `filter` is not a function, or `signal` is not an `AbortSignal` (an `AbortController` is not one). Each throws a `TypeError` that names the place and shows the value, for example `scorers[0].score must be a function, got undefined`.

`runEval` also throws a `RangeError` when `concurrency` is not an integer of at least 1 or `Infinity`.

## Outcomes

**Trial outcome** (`TrialResult.outcome`)

- `pass`: every score of the trial passed.
- `fail`: at least one score did not pass, or the task or a scorer threw a value that is not about infrastructure. When the task threw, the trial has no scores, and the `error` field records the error. When a scorer threw, its score does not pass, with the message as the reason.
- `error`: the task or a scorer threw a value that is about infrastructure (see [Errors](#errors)), or the trial timed out or was aborted. Core also ends a trial in `error` for a mistake in the use of trialkit. The `error` field records the cause. A thrown value is never a pass.

**Case outcome** (`CaseResult.outcome`)

- `pass`: the verdict of the trial fields (`trials`, `verdict`) is `pass`. A case passes when the required number of counted trials pass. A trial that ends in `error` does not count.
- `fail`: the verdict is `fail`. The reason gives the pass count and the failing score of the last failed trial, or `<name>: <message>` of the error that the task threw.
- `error`: the counted trials did not decide the verdict, and no more trials start. The errors used up `errorRetries`: the reason is the error of the last trial (`name: message`; an abort that ended the last retry shows as `AbortError: ...`). Or an abort or `finish()` kept the next trial from starting: the reason names it, `run aborted before the verdict` (the run signal; `summary.stoppedBy` is `'signal'`), `case aborted before the verdict` (the signal of the `runCase` option; no `stoppedBy`) or `run finished before the verdict` (`finish()` ended the run while the case ran, and nobody records that result). When the last trial ended in `error`, `; last error: <name>: <message>` follows. An error that a later trial superseded is not in the reason, and a trial that failed adds no `last error`. An error trial never turns into a fail. When the counted trials already decided the verdict, the verdict stands. A case with `xfail` that ends in `error` is also `error`.
- `skip`: the case did not run to a verdict. This happens for:
  - a case with `skip` in the dataset (the reason is its text);
  - a case that did not match `filter` (`filtered out`);
  - a case that started after the run was aborted (`run aborted`);
  - a case whose own signal (the `runCase` option) was aborted before it started (`case aborted`);
  - a case where the task called `ctx.skip(reason)`;
  - a case that the token budget stopped before its verdict.
- `xfail`: the case has `xfail` and the verdict is `fail`. The reason is the `xfail` text. The case is known to fail.
- `xpass`: the case has `xfail` and the verdict is `pass`. The reason is `marked xfail (<text>) but passed; remove the mark`. Remove the `xfail` mark.

A case that ends in `skip` after some of its trials ran (the token budget stopped it before its verdict, or the task called `ctx.skip` in a later trial) keeps the counts of those trials. Its `passes`, `failures`, `errors` and `trials` can be more than 0. The trial that ended in `ctx.skip` has no result, so no count has it.

## Set checks

A set check computes a value over many cases, for example the pass rate of one tag. Checks run in `finish()`, after every case.

### `rate({ name, where?, over? }).atLeast(threshold)`

Returns a `SetCheck` that passes when the rate is at least `threshold`.

- `over: 'cases'` (default): the rate of passing cases among the covered cases with outcome `pass` or `fail`.
- `over: 'trials'`: the rate of passing trials over all counted trials (pass and fail trials) of those cases.
- `over` must be `'cases'` or `'trials'`. Otherwise `rate` throws a `RangeError` when you call it, not when the run starts: `rate "<name>": over must be 'cases' or 'trials', got <value>`.
- `threshold` must be a number from 0 to 1. Otherwise `atLeast` throws a `RangeError`: `rate "<name>": threshold must be from 0 to 1, got <value>`. A string that holds a number, such as `'1'`, is not a number.

The check's reason gives the counts, the rate, the 95% Wilson interval and the threshold. Its `data` has `passes`, `n`, `low`, `high` and `threshold`. The counts are the ones that [`passRates`](#statistics) gives.

### `tag(name)`

Returns a `CasePredicate` that selects the cases with the tag. Use it as `where`: `rate({ name: 'billing', where: tag('billing') }).atLeast(0.95)`.

### Outcome of a check

Core decides the outcome in this order:

1. No case is covered: `where` selects no case, or every selected case has `skip` in the dataset. The outcome is `error` with the reason `no cases match`.
2. Some covered case did not run to a result. This includes a covered case with outcome `skip` and a case that did not run in this process, for example after a `-t` name filter in Vitest. The outcome is the value of `partialChecks`, with the reason `partial: <k> of <n> cases ran`. A check never passes or fails over a subset.
3. Some covered case has outcome `error`. The outcome is `error` with the reason `<k> of <n> cases errored`.
4. No covered case has outcome `pass` or `fail`, because they are all `xfail` or `xpass`. The outcome is `skip` with the reason `every covered case is xfail or xpass`.
5. Otherwise `evaluate` runs on the covered cases with outcome `pass` or `fail`. Core checks the result: `value` must be a finite number and `pass` a boolean, a `reason` must be a string, and `data` must be JSON (see [JSON values](#json-values)). A result that is not valid gives the outcome `error` with the reason `check "<name>" returned <problem>`. For example: `check "latency" returned value NaN; it must be a finite number`, or `check "latency" returned data NaN; it must be JSON: NaN is not valid JSON`. Otherwise the outcome is `pass` or `fail`, from `pass` in its result. The check keeps only the `value`, `reason` and `data` of the result.

When `where` throws, or `evaluate` throws a value about infrastructure, the outcome is `error` with the reason `the check threw: <message>`. When `evaluate` throws any other value, the outcome is `fail`, and the reason is the message.

Step 2 is what `partialChecks` controls. Its default is `'skip'`. With `partialChecks: 'fail'`, a partial check fails instead.

## Errors

- `infrastructureError(message, options?)`: returns an `Error` with the name `InfrastructureError` and a brand that marks it as infrastructure. Use it for an error of your own that is about infrastructure, not about quality: a service that answered 502, or a client that throws a plain `Error` for a failed call. `options.cause` sets the `cause`. The stack starts at the caller, not inside this function, so the code frame of a test runner points at your code (where the runtime has `Error.captureStackTrace`).
- `isInfrastructureError(value): boolean`: true when the value or a linked error has one of the signals below. It reads names and structure without SDK imports or `instanceof`, so it works across copies of a package and across realms. It never throws.

The brand is a plain property, `trialkit: 'infrastructure'`. Core reads it, with the other signals, to sort a thrown value, and it tells reporters and adapters which errors are about infrastructure. `ctx.skip()` throws an error with the brand `trialkit: 'skip'`, which core turns into the outcome `skip`.

The test error of an `error` case (see [Runner adapters](#runner-adapters)) is the exception. It has the brand under the symbol key `Symbol.for('trialkit')`, as a property that is not enumerable. Vitest copies every own string-keyed property of an error, also a non-enumerable one, into the `Serialized Error` block that it prints. `isInfrastructureError` reads both forms.

Trial errors are recorded as `ErrorInfo` values (`name`, `message`, optional `stack`, optional `cause`). The `cause` chain is recorded up to 3 levels deep. A trial that times out records the name `TimeoutError`. Core reads a thrown value defensively: a getter or a Proxy trap that throws gives no value for its field, so no thrown value can crash a run.

**The classification rule.** Core sorts every value that the task, a scorer, a set check or a test body throws into `error` or `fail`:

- `error`: the value is about infrastructure (`isInfrastructureError`), or core made it about a mistake in the use of trialkit. Such a mistake is a `run` or `score` that nobody awaited, an input that is not JSON, a scorer result that is not valid, or a refused runner feature. It keeps its own class, for example `TypeError`, and `isInfrastructureError` is false for it.
- `fail`: any other value, with its message as the reason. A wrong answer can show as a thrown value: `JSON.parse` of a reply that is not JSON throws a `SyntaxError`, and your code throws a `TypeError` on an output of the wrong kind. These lower the pass rate.

The rule checks the value and its linked errors breadth-first, at most three links and 64 values. It follows `cause`, `lastError` and each entry of `errors`, in that order. The signals are:

| Signal                                              | Examples                                                                                                                                                                                                                    |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The brand of `infrastructureError`                  | The errors that a judge throws for an unreadable reply and for a failed model call                                                                                                                                          |
| A timeout, abort or connection name                 | `AbortError`, `TimeoutError`, `APIConnectionTimeoutError`, `APITimeoutError`, `ReadTimeout`; see [the fixed list](https://github.com/lzehrung/trialkit/blob/main/spec/README.md#error-classification)                       |
| An exhausted SDK retry name and reason              | `RetryError` or `AI_RetryError` with `reason: 'maxRetriesExceeded'`; linked errors count independently of the reason                                                                                                        |
| An integer `status` or `statusCode` from 400 to 599 | On the value or its `response`: a 400, 401, 404, 429, 500 or 503                                                                                                                                                            |
| A network `code`                                    | `ECONNRESET`, `ECONNREFUSED`, `ECONNABORTED`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, `EPIPE`, `EHOSTUNREACH`, `ENETUNREACH`, `UND_ERR_SOCKET`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT` |
| The `TypeError` `fetch failed`                      | The `fetch` of Node.js when the network fails                                                                                                                                                                               |

An HTTP 4xx counts, because an HTTP error reply is never an answer of the model. A `status` of 399 or 600, a status that is a string, and a `code` such as `ENOENT` do not count. The `SyntaxError` of a `JSON.parse`, a plain `Error('unknown tool')` and a failed assertion are a `fail`. The trial records the error under `TrialCompleted.error` in both classes. `errorRetries` retries `error` trials only. `spec/fixtures/error-classes.json` pins the rule in both languages.

## Statistics

- `wilson(passes, n): Interval`: the 95% Wilson score interval of a pass rate, as `{ low, high }`. With `n = 0` the interval is `{ low: 0, high: 1 }`. The function throws a `RangeError` unless `passes` and `n` are integers with `0 <= passes <= n`.
- `rateDifference(a, b): RateDifference`: the difference `a - b` of two independent rates, as `{ difference, low, high }`, with its 95% interval (Newcombe's hybrid score method, from the two Wilson intervals). Each argument is a `Rate`, `{ passes, n }`. The function throws a `RangeError` when `a.n` or `b.n` is `0`, or when the counts are not valid for `wilson`.
- `passRates(results): { cases: Rate, trials: Rate }`: the pass counts of the cases that ran to a verdict. `results` is a list of objects with `outcome`, `passes` and `failures`, for example `RunResult.cases`. `cases` is the number of cases with the outcome `pass`, out of the cases with the outcome `pass` or `fail`. `trials` is the number of passing trials, out of the counted trials (pass and fail trials) of those cases. A case with another outcome (`error`, `skip`, `xfail` or `xpass`) is in neither count, and its trials are not counted. With no case that has a verdict, `n` is `0`. `rate()` counts the same way, so a report that uses `passRates` and a set check give the same numbers. Give the counts to `wilson` and `rateDifference`.

`Interval`, `Rate` and `RateDifference` are exported types. The Python package `trialkit-core` has the same functions (`wilson`, `rate_difference` and `pass_rates`; see [python/core](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md)).

## Model port

`ModelClient` is the port to a model provider. Judges and model-based scorers use it. The task calls the app's own client, so the eval tests the app's real call path.

```ts
export interface ModelClient {
  readonly id: string; // `<provider>:<model>`, for example `openai:gpt-5-mini`
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelReply>;
}
```

- `ModelRequest`: `messages` (`readonly ModelMessage[]`, each with `role` `'system' | 'user' | 'assistant'` and `content`), optional `jsonSchema` (`{ name, schema }`), optional `temperature` and optional `maxOutputTokens`.
- `ModelReply`: `text`, optional `json` (the parsed JSON, when the provider returned structured output), `model` (the model that answered, as the provider reports it), and optional `usage` (`TokenUsage`).
- `fromFunction(id, generate): ModelClient`: makes a `ModelClient` from a function. Use it for a client that has no adapter, or for a fake client in a test.

Core contains only the types and `fromFunction`. The adapters are `openaiModel` and `aiSdkModel`, in the subpaths `@trialkit/judge/openai` and `@trialkit/judge/ai-sdk`.

## Streaming

`fromStream` turns a streaming function into a `Task`:

```ts
export function fromStream<I, C, O>(
  stream: (input: I, ctx: TrialContext) => AsyncIterable<C>,
  collect: (chunks: C[]) => O,
): Task<I, O>;
```

- It reads every chunk of the stream. An SDK stream, a parsed server-sent-event stream, or an event emitter wrapped as an async iterable all fit.
- It records the time from the start of the call to the first chunk, in milliseconds, as the trial metric `firstChunkMs` (`ctx.metric`). A stream with no chunk records no metric. The total latency is `TrialResult.durationMs`.
- It stops reading when `ctx.signal` aborts, also while the source waits for its next chunk. The trial then ends in `error`, and the source gets `return()` so that it can close its connection. `fromStream` does not wait for the answer to `return()`: a source that is stuck may never give one.
- It calls `collect` once, at the end of the stream, with all the chunks in order. The result of `collect` is the output that the scorers get.

## JSON values

A value that core writes into an event or into a hash must be JSON. This holds for the `input`, `expected` and `metadata` of a case (the dataset hash covers them), the `config` of a run, the value of `ctx.attach`, and the `data` of the score of a scorer or of a set check. Core checks the value where you give it, so that a reporter never meets a value that it cannot write. A `jsonl` reporter that threw at the event would leave a file that ends before `RunCompleted`.

A JSON value is `null`, a boolean, a finite number, a string, an array of JSON values, or an object of JSON values: an object made by `{}`, `Object.create(null)` or `JSON.parse`. An object with a `toJSON` method counts as what `toJSON` gives, so a `Date` works. As in `JSON.stringify`, an `undefined`, a function or a symbol is left out as the member of an object, and it is `null` as the item of an array. The reason of the `TypeError` says why a value is not JSON. The Python package gives the same reasons for the first three, and `canonicalJson` has them too:

| Value                                                                                     | Reason                                                                                     |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `NaN`, `Infinity`, `-Infinity`                                                            | `NaN is not valid JSON`, `Infinity is not valid JSON`, `-Infinity is not valid JSON`       |
| a value with more than 500 levels of arrays and objects, or one that holds itself         | `nested deeper than 500 levels`                                                            |
| a lone surrogate (half of an emoji) in the dataset or in a config                         | `a string has a lone surrogate`                                                            |
| a `bigint`, a symbol, a `Map`, a `Set`, a typed array, an `Error`, an instance of a class | `a bigint is not a JSON value`, `a Map is not a JSON value`, `a Reply is not a JSON value` |

A lone surrogate in an attachment or in `data` is fine: the reporter writes it as the escape `\ud83d`, as `JSON.stringify` does. The dataset hash and the config hash cannot take one, because it has no UTF-8 bytes.

**Numbers.** A number is a double, as in JavaScript, and it has the text that ECMAScript gives it (`1e+21`, not `1000000000000000000000`). An integer that no double holds is `Infinity` when `JSON.parse` reads it, and so it has the reason `Infinity is not valid JSON`. In Python, an `int` has the text of the double that it becomes, and an `int` that is not a double has the same reason, so one JSON file gives one result in both languages.

**Several problems.** A value with more than one problem gives the first one in the order of its text: the items of an array in order, the members of an object in the order of its sorted keys, and a key before its value. A level that is too deep counts as soon as the walk enters it. The Python package gives the same first problem (`spec/fixtures/canonical-json.json`, `event-values.json`).

**The depth.** A JSON text that core reads or writes has at most 500 levels of arrays and objects: `[]` has one level, and `[[]]` has two. The Python package has the same limit for the same reason. The Python `json` module stops at about 1000 levels in Python 3.11 (a `RecursionError`), JavaScript reads far more, and two readers of one file must not disagree.

`readRuns` counts the levels of each line before it parses the line (see [Reading JSON Lines files](#reading-json-lines-files)). A reader counts the whole line, so a writer counts the levels of the event around the value, and `readRuns` reads each line that a reporter writes:

- The value of `ctx.attach` has at most 499 levels (the `Attachment` event takes one).
- The `config` of a run has at most 499 (the `RunStarted` event takes one).
- The `data` of a scorer has at most 497 (the `TrialCompleted` event, its `scores` array and the score take three).
- The `data` of a set check has at most 499.
- A field of a case has at most 498, because the text of the dataset hash is a list of cases.

`canonicalJson` has the limit for its own text, so it takes a value with 500 levels.

## Events and reporters

A run emits events. Each event has `schemaVersion`, `runId` and `time` (ISO 8601). The events are:

| Event            | Emitted when                                      | Main fields                                                                                                                          |
| ---------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `RunStarted`     | the run starts                                    | `evalName`, `dataset` (`id`, `hash`, `size`), `library`, `policy`, `labels`, and `config` and `configHash` when the run has a config |
| `CaseStarted`    | a case starts to run                              | `caseId`, `tags`                                                                                                                     |
| `TrialStarted`   | a trial starts                                    | `caseId`, `trial`                                                                                                                    |
| `TrialCompleted` | a trial ends with `pass`, `fail` or `error`       | `caseId`, `trial`, the trial fields (`metrics`, `usage`, optional `spans` and others)                                                |
| `Attachment`     | `ctx.attach` is called, and each call of the task | `caseId`, `trial`, `name`, `value`. The name `run` holds `{ input, output }` of one call of the task                                 |
| `CaseCompleted`  | a case has an outcome                             | `caseId`, `outcome`, `reason?`, `passes`, `failures`, `errors`, `inputHash?` (the hash of the input of a case that started)          |
| `CheckCompleted` | a set check has an outcome                        | `name`, `outcome`, `value?`, `reason?`, `data?`                                                                                      |
| `RunCompleted`   | the run finishes                                  | `summary`                                                                                                                            |

Order within a run: `RunStarted` is first and `RunCompleted` is last. A case that runs has `CaseStarted`, then for each trial `TrialStarted`, any `Attachment` events and `TrialCompleted`, then `CaseCompleted`. `CheckCompleted` events follow the last `CaseCompleted`. A trial whose task calls `ctx.skip` has no `TrialCompleted`. A case that is skipped before it runs (a `skip` mark, `filter`, an aborted run or case, the token budget) has only `CaseCompleted`. A case whose `filter` throws has no event at all. Events of different cases interleave when `concurrency` is more than 1.

The types of the events are exported (`TrialkitEvent` and one type for each event; the type of the `Attachment` event is `AttachmentAdded`). The JSON Schema is `spec/schemas/events.schema.json`, in the repository root.

Event `time` uses `performance.timeOrigin + performance.now()`. A frozen or moved `Date` does not change it, so date-dependent application tests do not reorder the history.

`Reporter` has these members:

- `onEvent(event): void | Promise<void>`: receives each event.
- `close?(): void | Promise<void>`: called once per run, after the run's last event. A reporter that several runs share gets one call per run.

Each reporter gets the events in order, but the run does not wait for a slow reporter. `finish()` waits for every reporter to handle its events and to close. A reporter that throws is recorded once in `RunResult.reporterErrors`, gets no more events from that run, and is still closed. When it also throws from `close()`, core does not record that second error: `reporterErrors` has at most one error for each reporter. Its error never changes an outcome.

### `consoleReporter(options?)`

Prints one summary per run when the run completes. Options:

- `write?: (text: string) => void`: default `console.log`.
- `verbose?: boolean`: also list the cases that passed. Default: `false`.

`null` or `undefined` for an option means that it is not given. A `write` that is not a function, a `verbose` that is not a boolean, and options that are not an object throw a `TypeError` when you create the reporter, not at the end of a run: `consoleReporter: write must be a function, got 5`. The Python function `console_reporter` does the same.

The summary is a header line, then one line for each case that did not pass (every case when `verbose` is set), then one line for each check. The header has the title, the count of each case outcome, and the run id. The title is the eval name, followed by the labels in brackets when there are any. Each line starts with a mark: `✓` pass, `✗` fail, `!` error, `-` skip, `·` xfail, `?` xpass. The reporter keeps state per run, so one reporter can serve several runs.

### `jsonl(sink)`

Writes each event as one line of JSON. `sink` is a `LineSink`: `write(line)` and an optional `close()`. Use it for a stream, an array in a test, or any other target. It works in every runtime.

`jsonl` keeps no state. It sends the events of every run to one sink, and it calls `sink.close()` once per run. A sink that several runs share is therefore closed after the first run. Give each run its own `jsonl(sink)`, or use a sink whose `close()` is safe to call twice. To write a file, use `jsonlFile`.

### `jsonlFile(options)` from `@trialkit/core/node`

Writes each event as one line of JSON to a file. It works in Node.js, Bun and Deno. It keeps state per run and writes one file per run, also when several runs share the reporter. The options are `RunFileOptions`: exactly one of the two below, as a non-empty string. Any other options make `jsonlFile` throw a `TypeError` when you create the reporter. A key whose value is `undefined` counts as not given.

- `{ dir }`: creates the directory and writes `<dir>/<slug>.<run id>.jsonl`. The slug is the eval name, with each run of characters other than letters and digits (of any script), `_`, `.` and `-` replaced by `-`. The run id is unique, so two evals, two workers or two runs never write one file.
- `{ path }`: writes exactly this file and creates its parent directories. The file is opened for exclusive creation. When it exists, the reporter fails with the message `jsonlFile: <path> already exists; delete it, or use { dir } for one file per run`, and the error is in `RunResult.reporterErrors`. Lines from two writers never interleave.

The file closes at the run's `RunCompleted`, or when a write fails. A suite of a runner adapter with no `reporters` option writes with `jsonlFile({ dir: 'eval-results' })` (see [`withDefaultReporters`](#withdefaultreportersoptions-from-trialkitcorenode)).

### `runFileOpener(options, reporter, extension)` from `@trialkit/core/node`

For the author of a file reporter, such as `junitFile` in `@trialkit/report-junit`, so that all file reporters follow one set of rules. It checks the options once, and returns the function that opens the file of one run:

```ts
import { runFileOpener } from '@trialkit/core/node';

const openFile = runFileOpener({ dir: 'eval-results' }, 'textFile', 'txt');
const file = await openFile({ evalName: 'capitals', runId: 'run-1' }); // eval-results/capitals.run-1.txt
await file.writeFile('done\n');
await file.close();
```

- `options: RunFileOptions`: exactly one of `{ dir }` and `{ path }`, as described for `jsonlFile`. The value must be a non-empty string. A key whose value is `undefined` counts as not given, so `{ dir, path: undefined }` is `{ dir }`. Any other options make `runFileOpener` throw a `TypeError` when you call it, not at the first run: `<reporter> needs exactly one of { dir } or { path }`, or `<reporter>: dir must be a non-empty string` (or `path`).
- `reporter: string`: the name of your reporter, for the messages.
- `extension: string`: the end of the file name that `{ dir }` makes, for example `'jsonl'`. `{ path }` uses its own name.

The returned function takes the `evalName` and the `runId` of the run; a `RunStarted` event fits. It creates the directory and the file, and resolves to a `FileHandle` of `node:fs/promises`. It opens the file for exclusive creation. When the file exists, it rejects with `<reporter>: <path> already exists; delete it, or use { dir } for one file per run`. It keeps no state: your reporter keeps the handle of each run, by `runId`, and closes it when the run ends. `RunFileOptions` is an exported type.

## Cases from a file

`readCases(path)` reads one UTF-8 JSON Lines (`.jsonl`) or CSV (`.csv`) file into an ordered `EvalCase<unknown, unknown>[]`. Use it as the `cases` of a dataset, or as the rows of `it.for`. Keep the file with the eval so changes to the input set are reviewed.

```ts
import { readCases } from '@trialkit/core/node';

const cases = await readCases('tickets.jsonl');
// In a definition: dataset: { id: 'support-tickets-v1', cases }
```

- JSON Lines requires `id` and `input` on each case. It accepts `expected`, `tags`, `metadata`, `skip` and `xfail`; `null` optional fields are absent. It follows the JSON Lines rules below for BOMs, line ends, blank lines, depth and numbers.
- CSV requires `id` and `input` columns, with optional `expected` and `tags`. Other columns become string-valued `metadata`. Quoted commas, escaped quotes and quoted line ends follow RFC 4180. An empty input is `''`, an empty expected cell is absent, and tags split on `;`. There are no options; the extension chooses the format. There is no fixed CSV field-size limit; the returned cases still occupy memory.
- A file with no cases, an invalid line or row, or a duplicate or empty id throws a `TypeError` that includes the file, its physical line and the reason. The dataset hash of a run is the same for cases from this reader and identical inline cases. See the [shared case contract](https://github.com/lzehrung/trialkit/blob/main/spec/README.md#cases-from-a-file).

## Reading JSON Lines files

`readRuns(paths, options?)` from `@trialkit/core/node` reads the runs from JSON Lines files, for example the files that `jsonlFile` wrote. `trialkit` (the CLI) and `@trialkit/report-mlflow` use it, so that no package needs its own reader. It works in Node.js, Bun and Deno.

```ts
import { readRuns } from '@trialkit/core/node';

for await (const { file, runs, problems } of readRuns(['eval-results'])) {
  for (const { line, reason } of problems) console.warn(`${file} line ${line ?? '-'}: ${reason}`);
  for (const run of runs) console.log(run.runId, run.events.length, run.complete);
}
```

`readRuns` returns an async iterable. It yields one item for each file, in the order of the file paths (sorted by UTF-16 code units, as `Array.prototype.sort` sorts), and it reads one file at a time. A long history therefore does not sit in memory.

- `paths`: an array of non-empty strings. Each one is a file, or a directory. For a directory, the reader takes the `.jsonl` files under it, at any depth. A symlink to a file is a file, and a symlink that leads nowhere is a file that cannot be read. The reader does not enter a symlink to a directory that it finds under a directory, so that a link to a parent cannot loop; a path that you name is followed. A file that two paths reach is read once, under the first of its paths in the order above: a path that you name twice, or a symlink and its target. Any other value makes `readRuns` throw a `TypeError` when you call it. A path that does not exist makes the iteration throw (`ENOENT`).
- `options.check?: (event) => string | undefined`: returns why an event cannot be used, or `undefined`. The reader leaves such an event out and records the reason as a problem, with the line of the event. It calls `check` for each event that passed the checks of the reader, except `Attachment` events. Use it to check the values that your code reads: the reader checks that the required fields are there, not their values.
- `options.attachments?: string[]`: the names of the `Attachment` events to return, for example `['run']`, the input and output of each task call. Default: none, because an attachment can be large. Any other value makes `readRuns` throw a `TypeError` when you call it.

Each item has these fields:

- `file`: the path of the file.
- `runs`: the runs of this file that no earlier file has. Each run has:
  - `runId`.
  - `events`: the events of the run in file order. The first one is `RunStarted`. `Attachment` events are not in the list, because they can be large.
  - `attachments`: the `Attachment` events of the run whose names are in `options.attachments`, in file order. It is empty without that option. The reader does not check the fields of these events. It leaves out an attachment of a run that has not started, and an attachment after `RunCompleted`, with or without the option, so the problems of a file stay the same.
  - `complete`: `true` when the run has its `RunCompleted` event. A run is not complete when its writer stopped before the end, for example when the process crashed.
- `problems`: what the reader left out. Each problem has a `reason` and, when it is about one line, the number of that line (`line`, from 1). The reader never throws for a file that it cannot use.

The reader accepts a byte order mark, Windows line endings, and blank lines (lines that hold only spaces and tabs). A line ends with `\n`, `\r\n` or `\r`. It does not end at U+2028 or U+2029, which a JSON string can hold. A line that holds any other character that is not JSON, also a no-break space alone, is a problem. These are the reasons of the problems:

| Reason                                          | Line | Meaning                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid JSON`                                  | yes  | The line is not JSON. For the last line of a file, the reason ends with `(the line is cut off, or the file is not JSON Lines)`: a writer that stops in the middle of a line cuts the last line off.                                                                                                                       |
| `invalid JSON: nested deeper than 500 levels`   | yes  | The line has more than 500 levels of arrays and objects, the event itself being the first. The reader counts the brackets and braces that are outside of strings before it parses, so a line that is not valid JSON gets this reason too, and an `Attachment` line is a problem. The Python reader gives the same reason. |
| `not a trialkit event`                          | yes  | The line is JSON, but it is not an object with a string `type`.                                                                                                                                                                                                                                                           |
| `schemaVersion <value> is not supported`        | yes  | The event has a `schemaVersion` other than `SCHEMA_VERSION` (see [Schema version](#schema-version)).                                                                                                                                                                                                                      |
| `no run id`                                     | yes  | The event has no `runId`, or an empty one.                                                                                                                                                                                                                                                                                |
| `<type> has no <field>`                         | yes  | The event lacks a field that the schema requires, or the field is `null`. With several fields, the reason lists them: `RunStarted has no policy, labels`. See below.                                                                                                                                                      |
| The reason that `check` returned                | yes  | The event is not valid for the code that reads it.                                                                                                                                                                                                                                                                        |
| `an event after RunCompleted of run <id>`       | yes  | `RunCompleted` is the last event of a run, so a later event comes from a second copy of the run, for example in a file that `cat run.jsonl run.jsonl` made. The reader keeps the first copy.                                                                                                                              |
| `RunStarted is not the first event of run <id>` | yes  | `RunStarted` is the first event of a run. This one comes later.                                                                                                                                                                                                                                                           |
| `run <id> has no RunStarted event`              | no   | The file has events of the run, but not its start. The reader leaves the whole run out.                                                                                                                                                                                                                                   |
| `run <id> is also in <file>`                    | no   | An earlier file has the run, for example a copy. The reader keeps the run of the first file.                                                                                                                                                                                                                              |
| `the file is empty`                             | no   | The file has no line with content.                                                                                                                                                                                                                                                                                        |
| `cannot read the file (<message>)`              | no   | The file system refuses the file, for example with `EACCES`, or the file is a symlink that leads nowhere.                                                                                                                                                                                                                 |

The reader checks that every event has the fields that the schema requires: `time` in every event, and the fields in the `required` list of its type in `spec/schemas/events.schema.json` (for example, `RunStarted` needs `evalName`, `dataset`, `library`, `policy` and `labels`). It does not check their values or their types, and it leaves an event of a type that it does not know as it is. A consumer therefore needs no check for a missing field, but it must check the type of each value that it reads.

A number in a line is a double, as `JSON.parse` reads it. An integer that no double holds, one with 400 digits for example, is `Infinity` (or `-Infinity` with a minus sign), so such a line is an event with that value, and `schemaVersion Infinity is not supported` when it is the schema version. The Python reader reads the same line the same way (`spec/fixtures/read-runs/huge-integer.jsonl`).

## Utilities

The `@trialkit/core/util` subpath exports small functions that core uses itself. Other trialkit packages and your own scorers can use them instead of private copies. They use only ECMAScript and web APIs, so they run in every runtime. The root entry does not export them.

```ts
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
  sha256Hex,
} from '@trialkit/core/util';
```

- `canonicalJson(value): string`: JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in RFC 8785. Equal values give equal text, whatever their key order. It accepts JSON values only. A `NaN`, a `bigint`, a `Map`, a class instance, a lone surrogate or a value with more than 500 levels of arrays and objects makes it throw a `TypeError`. The message is `canonicalJson: <reason>` (see [JSON values](#json-values)), for example `canonicalJson: NaN is not valid JSON`. The Python package has the same function, `canonical_json`, with the same reasons.
- `sha256Hex(text): Promise<string>`: the SHA-256 of the UTF-8 bytes of the text, as 64 lowercase hex digits with no prefix. It uses `crypto.subtle`. The dataset hash is `sha256:` plus this value.
- `describeValue(value): string`: describes any value for an error message or a reason. The result is the JSON text, clipped to 200 characters (a clipped text ends with `…`). `NaN` and `Infinity` show as themselves, and a `bigint` as `12n`. An object lists the keys that are array indices (`"2"`, `"10"`) first, in numeric order, and its other keys in the order that you added them, as `JSON.stringify` does. The Python function `describe_value` gives the same text for the same value. The function never throws, whatever the value is: a cycle, a `bigint` inside an object, a getter or a Proxy that throws, a revoked Proxy.
- `errorMessage(value): string`: the message of a thrown value: its `message` when that is a string, otherwise `describeValue(value)`. It reads the value, not its class, so it also works for an error from another realm, where `value instanceof Error` is `false` (see `isPlainObject`). The function never throws, whatever the value is. Write `` `fetch failed: ${errorMessage(error)}` ``, not `error instanceof Error ? error.message : …`.
- `misuseError(message, options?): TypeError`: an error for a mistake in the dataset or in the options of the caller, which a scorer finds while an eval runs. Examples: a case without the `expected` value that the scorer needs, or a picker that returns `undefined`. It is a `TypeError` that core knows. The trial ends in `error`, not in `fail`, because nothing is wrong with the answer under test. The test of the case in a runner keeps the class `TypeError`. Any other error that a scorer throws is a `fail`, with its message as the reason (see [Errors](#errors)). `options.cause` is the `cause` of the error. The stack starts at the caller, so that a test runner points at the code that found the mistake.
- `isPlainObject(value): value is Record<string, unknown>`: `true` for an object made by `{}`, `Object.create(null)` or `JSON.parse`. It also accepts such an object from another realm: a `vm` context, a Jest test, or a Vitest `vmThreads` worker. There, the result of `fetch(...).json()` has another `Object.prototype` than the test code. A value is plain when its prototype is `null`, or when the prototype has no prototype itself. It is `false` for arrays, `Date`, `Map`, class instances and every other value. `canonicalJson` accepts the same objects.

## Runner adapters

`@trialkit/vitest`, `@trialkit/jest` and `@trialkit/node-test` declare an eval as tests in the runner. They export `describeEval`, the test form, and `evalSuite`, the runner form of a definition. Their options, the outcome of each test and the closing hook are the same. The README of each adapter has its install steps, an example, and what differs for its runner. The pytest adapter for Python follows the same rules (see [The Python twin](#the-python-twin)).

### `describeEval(name, options, declare)`

Every adapter exports `describeEval`. Call it at the top level of a test file. It returns nothing. `name` is the eval name, which is also the dataset id. `declare` gets `it`, and each test that `it` declares is one case: the name of the test is the case id. One call is one eval and one run: the first test that runs starts it, and the closing hook ends it.

Declare each eval name and label mapping once per test file. Both forms reject duplicate suites with the same eval name and value-equal labels, regardless of label key order, display name or config. The error names the eval and labels. This check is per test file, not per process; `close()` releases the file's registrations after all its suites close.

```ts
describeEval('classify', { task: classify, trials: 3, verdict: 'majority' }, (it) => {
  it('double-charge', async ({ run }) => {
    expect(await run('I was charged twice.')).toBe('billing');
  });

  it.for(tickets)('$id', async ({ input, expected }, { run, score }) => {
    await score(exact(), await run(input), expected);
  });
});
```

`EvalOptions<I, O>` from `@trialkit/core/adapter` is the type of `options`. It has the options of `evalSuite` except `concurrency` (`name`, `reporters`, `trialTimeoutMs`, `runTimeoutMs`, `maxErrors`, `labels`, `config`, `partialChecks`, `tokenBudget` and `filter`, with the defaults below) and these:

| Option         | Meaning                                                                                                                                                | Default   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| `task`         | The function that `run` calls, usually the app's own entry: `(input, ctx) => output`. It gets the trial context, so a model call can use `ctx.signal`. | Required. |
| `trials`       | The most trials of a case that count toward the verdict. An integer of at least 1.                                                                     | `1`       |
| `verdict`      | How many trials must pass: `'all'`, `'majority'` or `{ atLeast: n }`.                                                                                  | `'all'`   |
| `earlyStop`    | Stop when the remaining trials cannot change the verdict.                                                                                              | `true`    |
| `errorRetries` | Extra trials for trials that end in `error`. They do not count toward `trials`. An integer of at least 0.                                              | `0`       |
| `checks`       | Set checks over the cases, with unique names. They run in the `set checks` test.                                                                       | None.     |

- **The tests.** `it(name, body)` declares one case, and `it(name, marks, body)` gives it marks: `tags`, `metadata`, `skip` (the case does not run, with this reason) and `xfail` (a fail becomes `xfail`, and a pass becomes `xpass`). `it` throws when its second argument has a key that is not a mark, for example a runner option such as `timeout` (the message names `trialTimeoutMs`).
- **Tables.** `it.for(rows)(name, body)` declares one case for each row. `$key` and `$a.b` in the name stand for fields of the row, and the `tags`, `metadata`, `skip` and `xfail` fields of a row are its marks.
- **Focus and skip.** `it.only` and `it.skip` are the runner's own. The cases that do not run are left out as by a name filter, so a set check that covers one is partial.
- **The body is the trial.** The body gets the trial context (`caseId`, `trial`, `signal`, `traceId`, `attach`, `span`, `spans`, `addUsage`, `metric`, `skip`), `run` and `score`. It runs once for each trial: up to `trials` counted trials plus `errorRetries`, one at a time, with early stop and the verdict of the trial fields. `trialTimeoutMs` limits each trial.
- **The outcome of a trial.** A body that returns passes. A body that throws is sorted by the rule of [Errors](#errors):
  - A value about infrastructure is an `error`: a timeout, an abort, an HTTP error status, a network failure or the brand of `infrastructureError`, on the value or its bounded linked errors.
  - Any other thrown value fails the trial, and its message is the reason: a failed `expect` (also the custom matchers of Vitest and the errors of Jest and `node:assert`), the error of a score that does not pass, a `SyntaxError` of a parser, a `TypeError` in the app. The adapter needs no list of assertion errors: the rule reads infrastructure signals without checking class identity.
  - What the task throws is sorted by the same rule when it leaves the body. The body can catch the error, for example `await expect(run('')).rejects.toThrow('empty ticket')`. An error about infrastructure still ends the trial in `error`.
  - When several things went wrong in one trial, the first of these decides: a refused runner feature, a call that was not awaited, a call that core refused, and then what the body threw.
  - Each trial that passes or fails records the score `assert@1`: 1 when the body passed, and 0 with the message of what the body threw when it failed. The name `assert` is reserved.
- **`run(input)`** calls the task with the input and the trial context, and returns its output as it is. It records the attachment `run`, `{ input, output }`. The input must be JSON. The input of the first `run` call of a trial is the input of the case, and a later trial whose first call has another input ends in `error`. After its trial ended, `run` throws and calls nothing. A `run` call that the body did not await, or that has not settled when the body returns, ends the trial in `error` (`run() was not awaited`). This also holds when the body then failed an assertion: `expect(run(x)).toBeTruthy()` and a bare `run(x)` check nothing.
- **`score(scorer, output, expected?)`** runs a scorer or a judge in this trial and records its score. The scorer gets the case id, the tags, the metadata, the latest input of `run` and `expected`.
  - A bad result, and a scorer that throws a value about infrastructure, end the trial in `error`, also when the body catches the error.
  - A scorer that throws any other value records a score that does not pass, with the message as the reason.
  - A score that does not pass throws `<scorer name>: <reason>`, and the trial fails. A body that catches this error passes, and the score stays recorded.
  - A second score with one name, a scorer named `assert`, and a `score` call that the body did not await or that has not settled when the body returns (`score() was not awaited`) end the trial in `error`.
- **Comparable runs.** The dataset hash covers the id and the marks of each case, not the rows of `it.for`. Each case records `CaseCompleted.inputHash`, the hash of the first `run` input, and `trialkit compare` leaves out a case whose input changed.
- **Declaration.** `describeEval` validates when you call it, with the messages of `startRun` and `createSuite`: the name, the options, each case id and each mark. The trial fields are options, with their own names (`trials must be an integer >= 1, got 0`).
  - A key that is not an option throws, with where it belongs or the option that it is close to: `describeEval: "trial" is not an option; did you mean "trials"?`, or `evalSuite: "trials" is not an option; trials is a field of the definition`. `startRun` and `runEval` do the same.
  - It throws for an eval with no test, for `it.for([])`, and for a callback that returns a promise: load data with a top-level `await` first.
  - It throws for two tests with one name, for a test named `set checks` when the eval has set checks, and for `it` that you call after the callback returned.
  - It calls `declare` when you call it, so a hook that you declare in the callback applies to the whole test file.
- **In the output.** Every case test shows its trial counts: `<passes>/<passes + failures> trials passed`, then `, 1 error` or `, <n> errors` when trials ended in `error`. It is an annotation of type `trials` in Vitest, a `console.info` line in Jest, and a diagnostic in `node:test`.
  - The message of a failed case starts with the counts and the verdict (`0/2 trials passed, needs 2; <message of the last failing trial>`), then one line for each other trial that did not pass. The error is the one that the body of the last failing trial threw (an assertion error, the error of a score, an error of the app), with its stack and its `actual` and `expected` values. So the runner prints its diff and the code frame of the `expect`, `score` or `throw`. When the task threw, the frames are those of its `throw` and its cause.
  - An `error` case has one line, `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>`, with the stack of the throw in the task and its cause as `cause`.
  - A mistake in the use of trialkit is not about infrastructure: a call that was not awaited, an input that is not JSON, a bad scorer or scorer result, a refused runner feature. The error keeps its class (`TypeError: 0/0 trials passed, 1 error, needs 2; TypeError: run() was not awaited`) and the frames of the call.
- **Fake timers.** A trial of a suite (`describeEval` or `evalSuite`) that would start with the fake timers of Vitest or Jest does not run, and its case ends in `error`. The adapter turned the timeout of the runner off, so the time limit of the trial is the only one, and fake timers would stop it. `runEval` keeps them: a unit test can drive the time limit with fake timers.

**Runner features that do not combine with trials.** A test runs once for all the trials of its case, so some features of the runner work differently. The README of each adapter lists the ones that its runner has.

| Feature                                                              | What trialkit does                                                                                                                                                                                       |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expect.soft` (Vitest)                                               | Refused: the case ends in `error`, and the message says to use `expect`.                                                                                                                                 |
| `expect.assertions(n)`, `expect.hasAssertions()` (Vitest, Jest)      | Refused: the runner counts the assertions of all the trials. The case ends in `error`.                                                                                                                   |
| Snapshots (Vitest, Jest)                                             | Refused: each trial would assert on a new output. After each trial the adapter compares the counters of the snapshot state of the file, and the case ends in `error`. `node:test` has nothing to detect. |
| `beforeEach`, `afterEach`, Vitest fixtures, function-scoped fixtures | They run once for each test, so the trials share their state. Make per-trial state in the body.                                                                                                          |
| Retries, repeats and the timeout of the runner                       | Turned off for the tests of an eval (Jest keeps `retryTimes`: a retry reports the first result). `trialTimeoutMs` bounds each trial.                                                                     |
| `test.concurrent`, `it.concurrent`, `it.fails`, `it.failing`         | Concurrent tests are not supported: body order is trial order, and set checks must run last. Use the `xfail` mark for a known failure.                                                                   |

For parallel test-form evals, put independent blocks in separate test files with distinct eval names. Let the runner run the files in parallel. Keep every set check with all the cases that it covers.

### `evalSuite(definition, options?)`

Use it when a script and a test run one definition, for example `runEval` with `concurrency` over a model matrix, or `calibrate`.

Every adapter exports `evalSuite`. Call it at the top level of a test file. It returns nothing. It declares one suite, named after the eval, with:

- one test for each case, in dataset order, named by the case id;
- a last test, `set checks`, when the eval has set checks;
- a hook that runs after the tests (see [The closing hook](#the-closing-hook)).

Each `evalSuite` call has its own run. The suites of one file run one after another. The first test that runs calls `startRun`.

`evalSuite` throws when you call it, so that a wrong definition or option fails the test file at once with one error, not every test with the same error. It checks all that `startRun` checks, with the same messages (see [Validation](#validation)): the options, the definition (its name, task, scorers, set checks and trial fields), the dataset, and its values, which must be JSON. It also checks what a runner needs:

- a `TypeError`, `name must be a non-empty string, got <value>`, when the suite name (the `name` option, or else the name of the eval) is not a non-empty string;
- a `TypeError`, `dataset "<id>" has no cases`, for a dataset with no case. A suite with no case has no test, so nothing else could report the problem;
- a `TypeError`, `dataset.cases[<i>].id must be a non-empty string, got <value>` or `dataset "<id>" has two cases with id "<id>"`, for a case id that is not a non-empty string or that another case has. The test names are the case ids, and a runner would rename or merge such tests;
- a `TypeError`, `dataset "<id>" has a case with id "set checks", the name of the test for the set checks; rename the case`, when the eval has set checks and a case has the id `set checks`.

An eval that is not valid fails the test file when it is declared. The closing hook has nothing to close.

#### Options

All options are optional. `SuiteOptions` from `@trialkit/core/adapter` is the type of `options`.

| Option           | Meaning                                                                                                                                                                                                                  | Default                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `name`           | The suite name. Set it when one file runs the same eval several times, for example once for each model.                                                                                                                  | The eval name.                                                                                |
| `reporters`      | `Reporter[]`. They receive the events of the run, in place of the default file. `[]` records nothing.                                                                                                                    | A `jsonlFile` that writes `eval-results/<eval name>.<run id>.jsonl` in the working directory. |
| `trialTimeoutMs` | Aborts a trial that takes longer. The trial ends in `error`. An integer from 1 to 2147483647.                                                                                                                            | `120000` (2 minutes).                                                                         |
| `runTimeoutMs`   | Whole-run case-execution deadline in milliseconds, an integer from 1 to 2147483647.                                                                                                                                      | Off.                                                                                          |
| `maxErrors`      | Error trials allowed across the run, including retries. A positive integer.                                                                                                                                              | Off.                                                                                          |
| `concurrency`    | Cases at the same time, as in `runEval`: an integer of at least 1 or `Infinity`. Definition form only.                                                                                                                   | `1`.                                                                                          |
| `labels`         | Free-form labels for the run, for example the git commit or the model. Each value is a string.                                                                                                                           | None.                                                                                         |
| `config`         | The configuration under test: a JSON object, recorded on `RunStarted` with its hash.                                                                                                                                     | None.                                                                                         |
| `partialChecks`  | `'skip'` or `'fail'`: the outcome of a set check when some of its cases did not run.                                                                                                                                     | `'skip'`.                                                                                     |
| `tokenBudget`    | Stops the run when its trials have used this many tokens. A positive integer. It counts only `ctx.addUsage`. When it keeps a case from starting, or when the trials reported no token, the closing hook fails the suite. | No budget.                                                                                    |
| `filter`         | `(evalCase) => boolean`. A case that does not match skips with the reason `filtered out`.                                                                                                                                | All cases.                                                                                    |

Except for `name`, `concurrency` and the default of `reporters`, these are the options of [`StartRunOptions`](#startrunoptions). There is no `signal` option: the runner supplies it. The runner's timeouts, retries and order are not options of `evalSuite`.

Definition suites start look-ahead only when the first selected case test runs. Each runner test awaits its own result; result arrays and set checks stay in dataset order. Different cases can interleave events, but each case keeps its event order and sequential trials. The bound is `concurrency`, also for token-budget overshoot. Thrown callbacks and aborted runner tests abort in-flight cases. Tasks started ahead cannot depend on `beforeEach` setup of a future test.

Vitest reads selected test modes; pytest reads its selected items. Jest and node:test do not expose a public selected-test list. Their adapters disable look-ahead under CLI name filters, and cases run only when their own test starts. For configuration-only or programmatic filters that do not appear in command arguments, use `concurrency: 1`. See each adapter README.

#### What a test does

A case test calls `run.runCase` and maps the outcome of the case:

| Case outcome | The test                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pass`       | passes.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `fail`       | fails with an `Error`. The message has the trial counts and the verdict (`0/2 trials passed, needs 2`), the failing score of the last failing trial, and one line for each failing score (`trial <n>: <scorer>: <reason>`) and each trial error.                                                                                                                                                                                  |
| `error`      | fails with an infrastructure error (`isInfrastructureError` is `true`). The message is one line: the counts, the verdict and the case reason. When the last trial erred, the stack is that of its error, so the code frame of the runner points at the `throw` in the task, and the error that the task's error names as its cause is the `cause` of the test error. An earlier error that a later trial superseded adds neither. |
| `skip`       | skips, with the case reason as the note.                                                                                                                                                                                                                                                                                                                                                                                          |
| `xfail`      | skips, with the note `xfail: <reason>`.                                                                                                                                                                                                                                                                                                                                                                                           |
| `xpass`      | passes, with a warning: the case is marked `xfail` but passed (`marked xfail (<text>) but passed; remove the mark`).                                                                                                                                                                                                                                                                                                              |

Every case test shows its trial counts. An `error` case always fails its test: an infrastructure problem must not look like a pass or a skip. A failure that has no frame in your code (a case of the definition form, and `set checks`) gets the stack of the `evalSuite` or `describeEval` call, so the runner points at that line. A runner that cannot skip a test that is running (Jest) passes the test and prints the note instead.

#### The `set checks` test

The last test calls `run.finish()`, which evaluates the set checks, and maps their outcomes:

- It fails when a check ended in `fail` or `error`. The message is `<k> of <n> set checks failed`, then one line for each check: its mark (`✓`, `✗`, `!` or `-`), name, outcome and reason.
- It skips when every check skipped.
- It passes when no check failed. When some checks skipped (some of their cases did not run), it passes with a warning that lists them.

#### Name filter, order and retries

- **Name filter.** A name filter of the runner runs one case, for example `-t <case id>` in Vitest and Jest. The other cases do not run, so a check that covers one of them ends in `skip` with the reason `partial: <k> of <n> cases ran`. With `partialChecks: 'fail'`, a partial check fails instead. A filter that matches only `set checks` runs no case, so every check that covers cases is partial.
- **Order.** `set checks` ends the run, so it must run after the cases. Vitest keeps the tests in order. Jest and node:test cannot keep the order of one suite under random order (`--randomize`, `--test-randomize`). When a case runs after `set checks`, its test fails with `<suite> > <case id> ran after "set checks"`. The message tells you not to randomize or reorder the tests.
- **Retries.** A case runs once. When the runner runs a test again (Jest with `jest.retryTimes`), the test reports the first result and runs nothing. The trial fields own the repeats: set `trials` and `errorRetries` on the eval.

#### One suite per model

`name` makes the suite name unique, so one file can run the same eval for each model. Set `labels` so that the reports can group the runs:

```ts
import { evalSuite } from '@trialkit/vitest';
import { triageEval } from './triage.eval';

for (const model of ['openai:gpt-5-mini', 'openai:gpt-5']) {
  evalSuite(triageEval(model), { name: `triage [${model}]`, labels: { model } });
}
```

Each run writes its own file to `eval-results/`, so the suites, and the workers or processes of the runner, never share a file. A file reporter of your own needs `{ dir }` for the same reason.

#### The closing hook

The adapter sends the events to the reporters of the suite: the `reporters` option, or else the default `jsonlFile`. It does not send them through the hooks or the reporters of the runner, and it prints nothing (Jest is the exception: see its README). The hook after the tests finishes the run and closes the reporters. It has no timeout, because a reporter may upload when it closes. It fails the suite in these cases, and the tests keep their outcomes:

- **A reporter threw.** The hook fails with one line for each error: `reporter error: <name>: <message>`. A missing record must not go unnoticed in CI.
- **The run stopped early.** The token budget, deadline, error limit, signal or a thrown filter stopped work (`summary.stoppedBy` is set). The hook fails with `run stopped early by <cause>: not every case ran to a verdict`. A partial run is not a pass, even when its case tests skipped. A thrown filter also fails its own test.
- **No case ran to a verdict.** Cases ran, no case and no set check failed or ended in `error`, and the run did not stop early. But no case has the outcome `pass`, `fail`, `xfail` or `xpass`: every case skipped (`ctx.skip`, a `skip` mark, a `filter` that drops every case, a runner that aborted every test). A skipped test does not fail, so the hook fails with `no case ran to a verdict`: a run that checked nothing is not a pass. When a test failed or the run stopped early, that says enough, so there is no such line. An eval whose cases are all `xfail` or `xpass` ran to a verdict, so it has no such line either.
- **A failed check whose test did not run.** If a filter left out `set checks`, the hook still evaluates the checks and reports each `fail` or `error` by name and reason. It does not repeat checks that their test already reported.
- **A set check is partial because cases skipped while they ran.** A set check skipped, and a case without a skip mark has the outcome `skip` (`ctx.skip`, `filter`, the token budget, an aborted test). The message is `set checks are partial: <k> of <n> cases skipped while they ran: "<id>" (<reason>), …. A set check over part of the cases is not a pass. Make the cases run, or mark them `skip` in the dataset.` `n` counts the cases without a skip mark that ran. A case that did not start (a name filter, `it.skip`, `it.only`) does not count: the person who ran the tests chose that.
- **A token budget that counted nothing.** `tokenBudget` is set, trials ran, and none reported a token: `tokenBudget set but the task reported no usage: call ctx.addUsage`. The budget counts only the tokens that reach `ctx.addUsage`, so it could stop nothing.

When no test ran, or only the `set checks` test ran (a name filter chose it), no case ran, and the hook adds no line about the verdict. The `set checks` test skips in that selection. The run record still has `summary.ok: false`, so a script that gates on the record does not claim a passing eval. The hook does nothing when no test ran, or when `startRun` threw: the tests already reported that error.

### `createSuite(definition, options?)`

An adapter for another runner uses `createSuite` from `@trialkit/core/adapter`. It does the work that does not depend on the runner and returns a `Suite`. `Suite`, `SuiteTest`, `SuiteOptions` and `TestReport` are exported types. A `Suite` has:

- `name: string`: the suite name.
- `tests: readonly SuiteTest[]`: one test for each case, in dataset order, and `set checks` after them when the eval has set checks.
- `select(names: readonly string[]): void`: supplies selected test names before the first test runs. Unselected cases never start. When the runner cannot provide the selection, select only the current test to disable look-ahead.
- `close(): Promise<void>`: ends the run and closes the reporters. It rejects in the cases of [The closing hook](#the-closing-hook).

A `SuiteTest` has a `name` (the case id, or `set checks`) and `run(signal?, hooks?)`:

- `run` returns a `TestReport`: `{ status: 'pass'; warning?: string }`, `{ status: 'skip'; message: string }` or `{ status: 'fail'; error: Error }`. For a case, it also has `case: { outcome, trials }`, which the runner shows (`trials` is the text of the trial counts). For `fail`, throw `report.error`, so that the runner fails the test.
- `run` rejects only when the test cannot run: the run did not start, or a case ran after `set checks`.
- `signal` is the abort signal of the runner's test. With definition-form look-ahead it aborts all in-flight cases; without look-ahead it stops that case only.
- `hooks.withinTrial(matcher, body)` runs a test-form body in an adapter-owned async context. `MatcherContext.score(scorer, output, expected?)` uses the trial's score pipeline; `reject(message)` throws a misuse error. The adapter must invoke `body` and return its promise. Default: core invokes the body directly. Core rejects score calls after the trial ends.
- `hooks.afterTrial` lets the adapter refuse a runner feature that does not combine with trials. It returns `'expect.soft'` or `'expect.assertions'` after a trial that used it, and the case ends in `error`.
- A test runs once: a second call, for example the retry of the runner, gets the first result.

`createTestSuite(name, options, declare, caller?)` is the same for the test form, and `describeEval` of each adapter calls it.

`createSuite` validates when you call it, as `evalSuite` does (see above), and starts the run when the first test runs. It also guards the order: a case that runs after `set checks` gets the error that says so. It uses the `reporters` of the options as `startRun` does, with no default file: pass the options through `withDefaultReporters` first, as the adapters do. The adapter declares a test for each of `tests`, maps the report to the calls of its runner, and calls `close` from a hook after the tests. In this example, `t.skip` and `t.warn` stand for the calls of your runner:

```ts
import type { EvalDefinition } from '@trialkit/core';
import { createSuite, type SuiteOptions } from '@trialkit/core/adapter';
import { withDefaultReporters } from '@trialkit/core/node';

export function evalSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: SuiteOptions = {},
): void {
  const suite = createSuite(definition, withDefaultReporters(options), evalSuite);
  describe(suite.name, () => {
    for (const { name, run } of suite.tests) {
      test(name, async (t) => {
        const report = await run(t.signal);
        if (report.status === 'fail') throw report.error;
        if (report.status === 'skip') t.skip(report.message);
        else if (report.warning !== undefined) t.warn(report.warning);
      });
    }
    afterAll(() => suite.close());
  });
}
```

The runner needs a few settings that `createSuite` cannot make for it:

- Turn off the timeout of the runner for the tests and for the closing hook. A case runs up to `trials + errorRetries` trials, and a reporter may upload when it closes. Core bounds each trial with `trialTimeoutMs`.
- Keep the tests in order, and turn off the retries of the runner, where the runner allows it.

#### `withDefaultReporters(options)` from `@trialkit/core/node`

Returns the options of a suite with the default reporter. When `reporters` is missing or `undefined`, it returns the options with `reporters: [jsonlFile({ dir: 'eval-results' })]`, a new reporter for each call. Otherwise it returns the options as they are, so `reporters: []` records nothing. A value that is not an object also stays as it is, and `createSuite` refuses it. `evalSuite` and `describeEval` of the three adapters call it.

### The Python twin

[`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) is the adapter for pytest 8 and 9. It maps the outcomes in the same way: one test for each case, named by the case id, and a last test, `set checks`, when the eval has set checks. Its `eval_suite(definition, ...)` takes the options of `SuiteOptions` as keyword arguments (`trial_timeout_ms`, `partial_checks`, `token_budget`, and the others with the same name). It returns the test function that pytest collects.

The code that does not depend on pytest is `create_suite` in `trialkit.core.adapter`, the twin of `createSuite` above. It validates when you call it, with the same rules (including the case ids), runs each test once, and guards the order. See the [core README of the Python package](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#runner-adapters).

The Python side differs in these points:

- `Suite.close()` returns the lines that fail the suite, where `close()` here rejects with them. A test has no abort signal. Ctrl+C cancels the asyncio task of the running case, and the run then ends with `stoppedBy: 'signal'`.
- A plugin of the package, `pytest_trialkit`, moves `set checks` to just after the last case of its suite when another plugin (`--ff`, or a random order plugin) changed the order. Only a case that still runs after it fails with the message that says not to randomize the tests.
- A hook at the end of the session closes the runs, also after `-x` and Ctrl+C. It prints the lines of [The closing hook](#the-closing-hook) in a `trialkit` section and sets the exit status to 1. No test fails. With `pytest-xdist`, each worker has its own run, and the controller prints the lines of each worker.

## Schema version

`SCHEMA_VERSION` is `1`. It is exported from the root entry, and every event carries it as `schemaVersion`. The version changes only on a breaking change to an event shape. Adding an optional field is not breaking. Readers must ignore fields that they do not know.

`VERSION` is the version of this package. Every `RunStarted` event records it in `library.version`.
