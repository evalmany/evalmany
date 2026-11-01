# @trialkit/core

The core of trialkit. It runs each case of an eval as one or more trials, decides the outcome of each case, evaluates set checks over the cases, and sends events to reporters. It also has the pass-rate statistics, the model port, and two reporters.

Pre-release: nothing is published yet.

- No runtime dependencies.
- Runtime-neutral. The root entry uses only ECMAScript and web APIs. Code that uses the file system is in the `@trialkit/core/node` subpath.
- ESM and CommonJS builds, each with its own type declarations.
- Design: [docs/design.md](../../docs/design.md), sections 6, 7 and 11.

## Install

```sh
npm install --save-dev @trialkit/core
```

Node.js 22.12 or later (`engines.node` is `>=22.12`). The root entry also runs in Bun and Deno. `@trialkit/core` is a peer dependency of every other trialkit package.

The root entry exports the definitions, the runner, the statistics, the model port, the reporters and the types:

```ts
import { defineEval, runEval } from '@trialkit/core';
```

The `@trialkit/core/node` subpath exports `jsonlFile`, which writes to the file system:

```ts
import { jsonlFile } from '@trialkit/core/node';
```

## Example

This example defines one eval with two cases, one scorer and one set check. It runs the eval with a console reporter.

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
  subject: async (country) => capitals[country] ?? '',
  scorers: [exact],
  checks: [rate({ name: 'pass rate' }).atLeast(0.9)],
});

const result = await runEval(definition, { reporters: [consoleReporter()] });
if (!result.summary.ok) process.exitCode = 1;
```

`runEval` resolves to a `RunResult`. `summary.ok` is `false` when a case or a check ended in `fail` or `error`, or when a token budget stopped the run.

## Definitions

### `defineEval(definition)`

Returns the definition unchanged. It exists so that TypeScript infers the input and output types. It does not validate the definition. `startRun` and `runEval` validate it (see [Running and options](#running-and-options)).

### `EvalDefinition<I, O, E>`

- `name: string`: the eval name. It appears in the events and, in `@trialkit/vitest`, in the suite name.
- `dataset: Dataset<I, E>`: the cases.
- `subject: Subject<I, O>`: the function under test.
- `scorers: readonly Scorer<I, O, E>[]`: at least one scorer. Every case is scored by every scorer.
- `policy?: TrialPolicy`: how many trials a case runs and how the verdict is reached. Default: one attempt.
- `checks?: readonly SetCheck[]`: checks over the cases.

### `EvalCase<I, E>`

- `id: string`: unique within the dataset.
- `input: I`: passed to the subject.
- `expected?: E`: passed to the scorers as `evalCase.expected`.
- `tags?: readonly string[]`: used by `tag()` and recorded in the `CaseStarted` event.
- `metadata?: Record<string, string | number | boolean>`.
- `skip?: string`: the case does not run. Its outcome is `skip` with this reason.
- `xfail?: string`: the case is known to fail, for this reason. See [Outcomes](#outcomes).

### `Dataset<I, E>`

- `id: string`: a name for the dataset. It is not part of the dataset hash.
- `cases: readonly EvalCase<I, E>[]`.

`startRun` hashes the dataset. The hash is `sha256:<hex>` of the canonical JSON (sorted keys, ECMAScript number formatting, as in RFC 8785) of each case's `id`, `input`, `expected`, `tags`, `metadata`, `skip` and `xfail`. Two datasets with the same cases have the same hash. A changed `skip` or `xfail` mark changes the hash. `RunResult.datasetHash` holds it.

`input`, `expected` and `metadata` must be JSON values. A `Date` works, through `toJSON`. A `bigint`, `NaN`, `Map` or class instance makes `startRun` throw a `TypeError`.

### `Subject<I, O>`

`(input: I, ctx: TrialContext) => Promise<O>`. It is usually a function that production code also calls. The `TrialContext` has these members:

- `caseId: string` and `attempt: number`: the case id and the 1-based trial number. A trial that ends in `error` also gets a number.
- `signal: AbortSignal`: aborts when the run aborts or when the trial times out.
- `traceId?: string`: set it to link the trial to a trace in your tracing backend. The trial result records the value.
- `attach(name, value)`: records a named value on the trial, for example the raw response. Each call adds one attachment and emits an `Attachment` event. An `undefined` value is recorded as `null`. Use JSON values: a value that `JSON.stringify` rejects (a `bigint`, a circular object) makes the `jsonl` reporter throw (see [Events and reporters](#events-and-reporters)).
- `addUsage({ inputTokens?, outputTokens? })`: adds model token usage to the trial. Each count must be finite and not negative. Otherwise the call throws a `RangeError`. Counts are rounded. Judges call it too.
- `metric(name, value)`: records a number on the trial, for example a latency. `value` must be finite. Otherwise the call throws a `RangeError`. A later call with the same name replaces the value. The numbers are in `TrialResult.metrics` and in `TrialCompleted.metrics`.
- `skip(reason): never`: throws a skip signal. The case ends with the outcome `skip` and this reason.

After a trial ends (for example, it timed out), later calls to `attach`, `addUsage` and `metric` do nothing.

### `Scorer<I, O, E>`

- `name: string` and `version: string`. Change `version` when the logic changes, so that old and new scores are not compared.
- `score({ evalCase, output, ctx }): ScoreValue | Promise<ScoreValue>`.

`ScoreValue` has `value` (a number from 0 to 1), `pass` (a boolean), and optional `reason` and `data`. Core checks the result. A `value` outside 0 to 1, or a `pass` that is not a boolean, throws a `TypeError`. The trial then ends in `error`. Each recorded score adds the scorer's `name` and `version`.

### `TrialPolicy`

- `attempts: number`: the most trials that count toward the verdict. An integer of at least 1. Default: `1`.
- `verdict: 'all' | 'majority' | { atLeast: number }`: how many counted trials must pass. `'all'` needs `attempts` passes. `'majority'` needs `Math.floor(attempts / 2) + 1` passes. `{ atLeast: n }` needs `n` passes. Default: `'all'`.
- `earlyStop?: boolean`: stop when the remaining attempts cannot change the verdict. Default: `true`.
- `errorRetries?: number`: extra trials for trials that end in `error`. They do not count toward `attempts`. An integer of at least 0. Default: `0`.

Omitted fields take these defaults. The verdict must be reachable: when it needs a number of passes that is not an integer from 1 to `attempts`, `startRun` throws a `RangeError`.

### `SetCheck`

- `name: string`.
- `where?: CasePredicate`: the cases that the check covers. Default: all cases. A case with `skip` in the dataset is never covered.
- `evaluate(results: readonly CaseResult[]): CheckValue`: receives the covered cases whose outcome is `pass` or `fail`. It returns `value`, `pass` and optional `reason` and `data`. See [Set checks](#set-checks).

`CasePredicate` is `(evalCase: EvalCase<unknown, unknown>) => boolean`.

## Running and options

### `runEval(definition, options?)`

Runs every case of the eval, then its set checks, and resolves to a `RunResult`.

- Validates `concurrency` (see below), then calls `startRun`.
- Runs the cases with a pool of `min(concurrency, cases)` workers. The trials of one case always run in sequence.
- Always finishes the run. When `filter` throws, the workers stop taking cases, the run emits `RunCompleted` and closes its reporters, and then `runEval` rethrows the error. A set check whose `where` or `evaluate` throws does not make `runEval` throw: that check ends in `error`.

### `startRun(definition, options?)`

Starts a run and resolves to a `Run`. It validates the definition and the options, hashes the dataset, and emits `RunStarted`. Runner adapters use it.

`Run<I, E>` has these members:

- `id: string`: the run id, a UUID.
- `runCase(evalCase): Promise<CaseResult>`: runs one case and emits its events. Runner adapters call it once per test. It throws if the run is finished (`run <id> is finished; start a new run`) or if the case already ran in this run (`case "<id>" already ran in run <id>`).
- `finish(): Promise<RunResult>`: runs the set checks, emits `CheckCompleted` and `RunCompleted`, and closes the reporters. Calling it again returns the same promise. Cases that did not run are missing from `RunResult.cases`.

### `RunResult`

- `runId`, `evalName`, `datasetId` and `datasetHash`.
- `cases: CaseResult[]`, in dataset order.
- `checks: CheckResult[]`, in the order of `EvalDefinition.checks`.
- `summary: RunSummary`:
  - `cases` and `checks`: the count of each outcome.
  - `ok`: `true` when no case and no check ended in `fail` or `error`, and no token budget stopped the run. `skip`, `xfail` and `xpass` do not make it `false`.
  - `durationMs`.
  - `usage`: the `inputTokens` and `outputTokens` of all trials of the run.
  - `stoppedBy?`: `'tokenBudget'` when the token budget stopped the run.
- `reporterErrors: ErrorInfo[]`: errors that reporters threw. They never change an outcome.

### `StartRunOptions`

Every option is optional.

- `trialTimeoutMs?: number`: aborts a trial that takes longer. The trial ends in `error` with the message `trial timed out after <n> ms`, also when the subject ignores the signal. Without this option, a trial has no timeout. An integer from 1 to 2147483647.
- `reporters?: readonly Reporter[]`: receive the events. Default: none.
- `filter?: CasePredicate`: a case that does not match gets the outcome `skip` with the reason `filtered out`.
- `signal?: AbortSignal`: aborts the run. Running trials end in `error`. Cases that have not started get the outcome `skip` with the reason `run aborted`.
- `labels?: Record<string, string>`: free-form labels, for example the git commit or the environment. They appear in `RunStarted`. Default: `{}`.
- `partialChecks?: 'skip' | 'fail'`: the outcome of a set check when some of its covered cases did not run. Default: `'skip'`. See [Set checks](#set-checks).
- `tokenBudget?: number`: stops the run when its trials have used this many tokens (input plus output, from `ctx.addUsage`). Trials that are running finish, and no new trial starts. A case that has no verdict then ends in `skip` (`token budget of <n> reached`, or `token budget of <n> reached before the verdict` for a case that had started). `summary.stoppedBy` is `'tokenBudget'` and `summary.ok` is `false`. A run whose last trial uses the budget up exactly, with every case decided, is complete: no `stoppedBy`. A positive integer.

### `RunOptions`

`RunOptions` extends `StartRunOptions` with:

- `concurrency?: number`: the number of cases that run at the same time. An integer of at least 1, or `Infinity`. Default: `1`. `startRun` does not read this option.

### Validation

`startRun` (and so `runEval`) throws before the run starts when:

- `scorers` is empty. It throws a `TypeError`: `eval "<name>" needs at least one scorer`.
- Two cases have the same id. It throws a `TypeError`: `dataset "<id>" has two cases with id "<id>"`.
- `policy.attempts` is not an integer of at least 1, `policy.errorRetries` is not an integer of at least 0, or the verdict needs a number of passes that is not an integer from 1 to `attempts`. It throws a `RangeError`.
- `tokenBudget` or `trialTimeoutMs` is outside its range. It throws a `RangeError`.
- A case holds a value that is not JSON (see `Dataset` above). It throws a `TypeError`.

`runEval` also throws a `RangeError` when `concurrency` is not an integer of at least 1 or `Infinity`.

## Outcomes

Each trial has an outcome. Each case has an outcome. Each set check has an outcome.

**Trial outcome** (`TrialResult.outcome`)

- `pass`: every score of the trial passed.
- `fail`: at least one score did not pass.
- `error`: the subject or a scorer threw, or the trial timed out or was aborted. The `error` field records the cause. A thrown value is never a pass or a fail.

**Case outcome** (`CaseResult.outcome`)

- `pass`: the policy's verdict is `pass`. A case passes when the required number of counted trials pass. A trial that ends in `error` does not count.
- `fail`: the policy's verdict is `fail`. The reason gives the pass count and the failing score of the last failed trial.
- `error`: the `error` trials ended the case before the counted trials decided the verdict (more `error` trials than `errorRetries`, or an aborted run). The reason is the last trial error (`name: message`). An error trial never turns into a fail. When the counted trials already decided the verdict, the verdict stands. A case with `xfail` that ends in `error` is also `error`.
- `skip`: the case did not run to a verdict. This happens for a case with `skip` in the dataset (the reason is its text), for a case that did not match `filter` (`filtered out`), for a case that started after the run was aborted (`run aborted`), for a case where the subject called `ctx.skip(reason)`, and for a case that the token budget stopped before its verdict.
- `xfail`: the case has `xfail` and the verdict is `fail`. The reason is the `xfail` text. The case is known to fail.
- `xpass`: the case has `xfail` and the verdict is `pass`. The reason is `marked xfail (<text>) but passed; remove the mark`. Remove the `xfail` mark.

## Set checks

A set check computes a value over many cases, for example the pass rate of one tag. Checks run in `finish()`, after every case.

### `rate({ name, where?, over? }).atLeast(threshold)`

Returns a `SetCheck` that passes when the rate is at least `threshold`.

- `over: 'cases'` (default): the rate of passing cases among the covered cases with outcome `pass` or `fail`.
- `over: 'trials'`: the rate of passing trials over all counted trials (pass and fail trials) of those cases.
- `threshold` must be from 0 to 1. Otherwise `atLeast` throws a `RangeError`.

The check's reason gives the counts, the rate, the 95% Wilson interval and the threshold. Its `data` has `passes`, `n`, `low`, `high` and `threshold`.

### `tag(name)`

Returns a `CasePredicate` that selects the cases with the tag. Use it as `where`: `rate({ name: 'billing', where: tag('billing') }).atLeast(0.95)`.

### Outcome of a check

Core decides the outcome in this order:

1. No case is covered: `where` selects no case, or every selected case has `skip` in the dataset. The outcome is `error` with the reason `no cases match`.
2. Some covered case did not run to a result. This includes a covered case with outcome `skip` and a case that did not run in this process, for example after a `-t` name filter in Vitest. The outcome is the value of `partialChecks`, with the reason `partial: <k> of <n> cases ran`. A check never passes or fails over a subset.
3. Some covered case has outcome `error`. The outcome is `error` with the reason `<k> of <n> cases errored`.
4. No covered case has outcome `pass` or `fail`, because they are all `xfail` or `xpass`. The outcome is `skip` with the reason `every covered case is xfail or xpass`.
5. Otherwise `evaluate` runs on the covered cases with outcome `pass` or `fail`. The outcome is `pass` or `fail`, from `pass` in its result.

When `where` or `evaluate` throws, the outcome is `error` with the reason `the check threw: <message>`.

Step 2 is what `partialChecks` controls. Its default is `'skip'`. With `partialChecks: 'fail'`, a partial check fails instead.

## Errors

- `infrastructureError(message, options?)`: returns an `Error` with the name `InfrastructureError` and a brand that marks it as infrastructure. Use it for an error that is about infrastructure (a timeout, a 5xx response), not about quality. `options.cause` sets the `cause`.
- `isInfrastructureError(value): boolean`: checks the brand. It does not use `instanceof`, so it works across copies of the package and across serialization.

The brand is a plain property, `trialkit: 'infrastructure'`. Core ends a trial in `error` for any thrown value and does not read this brand. The brand tells reporters and adapters which errors are about infrastructure. `ctx.skip()` throws an error with the brand `trialkit: 'skip'`, which core turns into the outcome `skip`.

Trial errors are recorded as `ErrorInfo` values (`name`, `message`, optional `stack`, optional `cause`). The `cause` chain is recorded up to 3 levels deep. A trial that times out records the name `TimeoutError`.

## Statistics

- `wilson(passes, n): Interval`: the 95% Wilson score interval of a pass rate, as `{ low, high }`. With `n = 0` the interval is `{ low: 0, high: 1 }`. The function throws a `RangeError` unless `passes` and `n` are integers with `0 <= passes <= n`.
- `rateDifference(a, b): RateDifference`: the difference `a - b` of two independent rates, as `{ difference, low, high }`, with its 95% interval (Newcombe's hybrid score method, from the two Wilson intervals). Each argument is a `Rate`, `{ passes, n }`. The function throws a `RangeError` when `a.n` or `b.n` is `0`, or when the counts are not valid for `wilson`.

`Interval`, `Rate` and `RateDifference` are exported types. The Python package `trialkit-core` has the same two functions (see [python/core](../../python/core/README.md)).

## Model port

`ModelClient` is the port to a model provider. Judges and model-based scorers use it. The subject calls the app's own client, so the eval tests the app's real call path.

```ts
export interface ModelClient {
  readonly id: string; // `<provider>:<model>`, for example `openai:gpt-5-mini`
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelReply>;
}
```

- `ModelRequest`: `messages` (`readonly ModelMessage[]`, each with `role` `'system' | 'user' | 'assistant'` and `content`), optional `jsonSchema` (`{ name, schema }`), optional `temperature` and optional `maxOutputTokens`.
- `ModelReply`: `text`, optional `json` (the parsed JSON, when the provider returned structured output), `model` (the model that answered, as the provider reports it), and optional `usage` (`TokenUsage`).
- `fromFunction(id, generate): ModelClient`: makes a `ModelClient` from a function. Use it for a client that has no adapter, or for a fake client in a test.

Core contains only the types and `fromFunction`. The adapter packages are `@trialkit/model-openai` and `@trialkit/model-ai-sdk`.

## Streaming

`fromStream` turns a streaming function into a `Subject`:

```ts
export function fromStream<I, C, O>(
  stream: (input: I, ctx: TrialContext) => AsyncIterable<C>,
  collect: (chunks: C[]) => O,
): Subject<I, O>;
```

- It reads every chunk of the stream. An SDK stream, a parsed server-sent-event stream, or an event emitter wrapped as an async iterable all fit.
- It records the time from the start of the call to the first chunk, in milliseconds, as the trial metric `firstChunkMs` (`ctx.metric`). A stream with no chunk records no metric. The total latency is `TrialResult.durationMs`.
- It stops reading when `ctx.signal` aborts. The trial then ends in `error`, and the source gets `return()` so that it can close its connection.
- It calls `collect` once, at the end of the stream, with all the chunks in order. The result of `collect` is the output that the scorers get.

## Events and reporters

A run emits events. Each event has `schemaVersion`, `runId` and `time` (ISO 8601). The events are:

| Event            | Emitted when                                | Main fields                                                                 |
| ---------------- | ------------------------------------------- | --------------------------------------------------------------------------- |
| `RunStarted`     | the run starts                              | `evalName`, `dataset` (`id`, `hash`, `size`), `library`, `policy`, `labels` |
| `CaseStarted`    | a case starts to run                        | `caseId`, `tags`                                                            |
| `TrialStarted`   | a trial starts                              | `caseId`, `attempt`                                                         |
| `TrialCompleted` | a trial ends with `pass`, `fail` or `error` | `caseId`, `attempt`, the trial fields (`metrics`, `usage` and others)       |
| `Attachment`     | `ctx.attach` is called                      | `caseId`, `attempt`, `name`, `value`                                        |
| `CaseCompleted`  | a case has an outcome                       | `caseId`, `outcome`, `reason?`, `passes`, `failures`, `errors`              |
| `CheckCompleted` | a set check has an outcome                  | `name`, `outcome`, `value?`, `reason?`, `data?`                             |
| `RunCompleted`   | the run finishes                            | `summary`                                                                   |

Order within a run: `RunStarted` is first and `RunCompleted` is last. A case that runs has `CaseStarted`, then for each trial `TrialStarted`, any `Attachment` events and `TrialCompleted`, then `CaseCompleted`. `CheckCompleted` events follow the last `CaseCompleted`. A trial whose subject calls `ctx.skip` has no `TrialCompleted`. A case that is skipped before it runs (a `skip` mark, `filter`, an aborted run, the token budget) has only `CaseCompleted`. Events of different cases interleave when `concurrency` is more than 1.

The types of the events are exported (`TrialkitEvent` and one type for each event; the type of the `Attachment` event is `AttachmentAdded`). The JSON Schema is `spec/schemas/events.schema.json`, in the repository root.

`Reporter` has these members:

- `onEvent(event): void | Promise<void>`: receives each event.
- `close?(): void | Promise<void>`: called once per run, after the run's last event. A reporter that several runs share gets one call per run.

Each reporter gets the events in order, but the run does not wait for a slow reporter. `finish()` waits for every reporter to handle its events and to close. A reporter that throws is recorded once in `RunResult.reporterErrors`, gets no more events from that run, and is still closed. Its error never changes an outcome.

### `consoleReporter(options?)`

Prints one summary per run when the run completes. Options:

- `write?: (text: string) => void`: default `console.log`.
- `verbose?: boolean`: also list the cases that passed. Default: `false`.

The summary is a header line, then one line for each case that did not pass (every case when `verbose` is set), then one line for each check. The header has the title, the count of each case outcome, and the run id. The title is the eval name, followed by the labels in brackets when there are any. Each line starts with a mark: `✓` pass, `✗` fail, `!` error, `-` skip, `·` xfail, `?` xpass. The reporter keeps state per run, so one reporter can serve several runs.

### `jsonl(sink)`

Writes each event as one line of JSON. `sink` is a `LineSink`: `write(line)` and an optional `close()`. Use it for a stream, an array in a test, or any other target. It works in every runtime.

`jsonl` keeps no state. It sends the events of every run to one sink, and it calls `sink.close()` once per run. A sink that several runs share is therefore closed after the first run. Give each run its own `jsonl(sink)`, or use a sink whose `close()` is safe to call twice. To write a file, use `jsonlFile`.

### `jsonlFile(options)` from `@trialkit/core/node`

Writes each event as one line of JSON to a file. It works in Node.js, Bun and Deno. It keeps state per run and writes one file per run, also when several runs share the reporter. Options are one of:

- `{ dir }`: creates the directory and writes `<dir>/<slug>.<run id>.jsonl`. The slug is the eval name, with each run of characters other than letters and digits (of any script), `_`, `.` and `-` replaced by `-`. The run id is unique, so two evals, two workers or two runs never write one file.
- `{ path }`: writes exactly this file and creates its parent directories. The file is opened for exclusive creation. When it exists, the reporter fails with the message `jsonlFile: <path> already exists; delete it, or use { dir } for one file per run`, and the error is in `RunResult.reporterErrors`. Lines from two writers never interleave.

The file closes at the run's `RunCompleted`, or when a write fails.

## Schema version

`SCHEMA_VERSION` is `1`. It is exported from the root entry, and every event carries it as `schemaVersion`. The version changes only on a breaking change to an event shape. Adding an optional field is not breaking. Readers must ignore fields that they do not know.

`VERSION` is the version of this package. Every `RunStarted` event records it in `library.version`.
