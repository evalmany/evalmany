# @trialkit/core

A dependency-free engine for LLM evals: it repeats each case, decides a verdict, keeps outages separate from quality failures, and emits JSON Lines events.

## Install

```sh
npm install --save-dev @trialkit/core
```

Node.js 22.23.4 or later and TypeScript 5.4 or later. No dependencies. The root entry also runs in Bun and Deno; file APIs are only in [`@trialkit/core/node`](#node-files).

## Example

```ts
import { defineEval, runEval } from '@trialkit/core';

const capitals = defineEval({
  name: 'capital-cities',
  dataset: { cases: [{ id: 'france', input: 'France', expected: 'Paris' }] },
  task: (country) => (country === 'France' ? 'Paris' : ''),
  scorers: [
    {
      name: 'exact',
      version: '1',
      score: ({ output, evalCase }) => {
        const pass = output === evalCase.expected;
        return { value: Number(pass), pass };
      },
    },
  ],
});

const result = await runEval(capitals);
if (!result.summary.ok || result.reporterErrors.length > 0) process.exitCode = 1;
```

- `TrialPolicy` defaults to one trial and an `all` verdict; change it for variable model output.
- An outage, timeout or infrastructure error is an `error`; a wrong answer is a `fail`.
- Add a `Reporter` to save the event stream; [`jsonlFile`](#node-files) writes one JSON Lines file per run.

## API reference

### Definitions

`defineEval(definition)` returns its argument unchanged so TypeScript infers `I`, `O` and `E`; it does not validate. `runEval` and the adapter factories validate before a run starts.

| Export                    | Contract                                                                                                                                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EvalDefinition<I, O, E>` | `name`, `dataset`, `task` and at least one uniquely named `Scorer`; optional `checks` and the `TrialPolicy` fields.                                                                                      |
| `Dataset<I, E>`           | A non-empty readonly `cases` list. `id` defaults to the eval name and is not in the dataset hash.                                                                                                        |
| `EvalCase<I, E>`          | A unique, non-empty `id`, an `input`, and the optional fields below.                                                                                                                                     |
| `Task<I, O>`              | `(input, ctx) => O \| Promise<O>`; call the path that production uses.                                                                                                                                   |
| `Scorer<I, O, E>`         | A non-empty `name` and `version`, and `score(args)`. Change `version` when the logic changes.                                                                                                            |
| `ScoreArgs<I, O, E>`      | `evalCase`, `output`, `ctx` and `spans`. Core always supplies `spans`; direct calls of a scorer may omit it.                                                                                             |
| `ScoreValue` / `Score`    | `value`, `pass`, optional `reason` and optional JSON `data`; a recorded `Score` adds the scorer's `name` and `version`. A scorer value is 0–1; a set-check value is any finite number.                   |
| `SetCheck`                | A unique `name`, optional `where` (a `CasePredicate`: `(evalCase) => boolean`; a falsy result excludes the case; default: all non-skipped cases) and `evaluate(results)`. See [Set checks](#set-checks). |

| `EvalCase` field | Default | Meaning                                                                                    |
| ---------------- | ------- | ------------------------------------------------------------------------------------------ |
| `expected`       | None    | Value that scorers receive.                                                                |
| `tags`           | None    | String tags; `tag()` selects them.                                                         |
| `metadata`       | None    | String, finite-number or boolean labels (`Metadata`).                                      |
| `skip`           | None    | Non-empty reason; the case does not run.                                                   |
| `xfail`          | None    | Non-empty reason; a failed verdict becomes `xfail`, and a passing verdict becomes `xpass`. |

Each definition-form trial gets a fresh copy of the case `input`: plain objects, and arrays whose prototype is exactly `Array.prototype`, with property descriptors kept and accessors left uncalled. Anything else (array subclasses, class instances, `Date`, `URL`, `Buffer`) is shared and not traversed, so a task or scorer that mutates it changes the dataset and what later trials see.

#### `TrialContext`

| Member                | Contract                                                                                          |
| --------------------- | ------------------------------------------------------------------------------------------------- |
| `caseId`, `trial`     | Case id and one-based trial number.                                                               |
| `signal`              | Aborts on run cancellation, trial timeout or trial end; pass it to work that can wait.            |
| `traceId`             | Optional string recorded with the trial; assign `undefined` to clear it.                          |
| `attach(name, value)` | Snapshots JSON data into an `Attachment` event; `undefined` becomes `null`. `run` is reserved.    |
| `log(message, data?)` | Emits a bounded trial log with optional JSON `data` (`null` and `undefined` omit it).             |
| `span(span)`, `spans` | Adds a validated finished span; reads the immutable recorded spans ([Agent spans](#agent-spans)). |
| `addUsage(usage)`     | Adds finite, non-negative token usage and USD cost; counts are rounded.                           |
| `metric(name, value)` | Records a finite number under a string name; the last value for a name wins.                      |
| `skip(reason)`        | Ends the open case as `skip`; usage already added still counts.                                   |

Calls and assignments after a trial ends do nothing, except that `skip` still throws.

`TokenUsage` has optional `inputTokens`, `outputTokens`, `cachedInputTokens`, `reasoningTokens` and `cost`. `UsageInput` also takes the AI SDK fields `inputTokenDetails.cacheReadTokens` and `outputTokenDetails.reasoningTokens` (a detail must be an object); `UsageBy` has optional `task` and `scorers` totals. A `null` field is absent. `addUsage` treats a non-object, and a non-empty object with no usage field, as misuse; an empty object records nothing.

A log entry (a `trialkit.log.v1` attachment) has a one-based sequence and a trial-relative offset. An entry is at most 8 KiB; a trial accepts at most 1,000 entries and 256 KiB in total; an invalid or excess entry is misuse ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/trial-logs.md)). Log data can hold secrets: redact it first.

#### `TrialPolicy`

`Verdict` is `'all' | 'majority' | { atLeast: number }`. A missing, `undefined` or `null` policy field takes its default.

| Field          | Default | Meaning                                                                              |
| -------------- | ------- | ------------------------------------------------------------------------------------ |
| `trials`       | `1`     | Maximum counted trials; an integer of at least 1.                                    |
| `verdict`      | `'all'` | Required passes: all, more than half, or `atLeast`. `atLeast` is 1 through `trials`. |
| `earlyStop`    | `true`  | Stop when the remaining trials cannot change the verdict.                            |
| `errorRetries` | `0`     | Extra trials after `error` outcomes. Errors do not count toward `trials`.            |

### Running and options

- `runEval(definition, options?)` runs every case, finishes checks and reporters, and returns `Promise<RunResult>`. Cases can run concurrently; the trials of one case stay sequential.
- `RunOptions` is `StartRunOptions` plus `concurrency` (`runEval` only). Adapter authors use `startRun` and `Run` from [`@trialkit/core/adapter`](#runner-adapters).

`undefined` and `null` mean "not supplied". Core checks every option before work starts, and it throws, with a hint, for an unknown key.

| `StartRunOptions` / `RunOptions` field | Default   | Meaning                                                                                                              |
| -------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------- |
| `trialTimeoutMs`                       | `120000`  | Per-trial limit in milliseconds, 1 through 2147483647. A timeout is an `error`.                                      |
| `runTimeoutMs`                         | Off       | Whole-run case-execution limit in milliseconds, 1 through 2147483647.                                                |
| `maxErrors`                            | Off       | Stop after this positive number of error trials, retries included.                                                   |
| `reporters`                            | None      | `readonly Reporter[]` that receive the events.                                                                       |
| `filter`                               | All cases | `CasePredicate`; non-matching cases are `skip`. A throw stops the run, and `runEval` rethrows it.                    |
| `signal`                               | None      | `AbortSignal` for the run. Running trials error; work that could not start makes the run incomplete.                 |
| `labels`                               | `{}`      | String-valued run labels recorded by `RunStarted`.                                                                   |
| `config`                               | None      | Plain JSON object recorded with a hash; see [The config of a run](#the-config-of-a-run).                             |
| `partialChecks`                        | `'skip'`  | Outcome when a covered case did not run: `'skip'` or `'fail'`.                                                       |
| `tokenBudget`                          | No budget | Positive limit for input plus output tokens that reach `addUsage`. Running trials finish; later work does not start. |
| `concurrency`                          | `1`       | `RunOptions` only: an integer of at least 1, or `Infinity`.                                                          |

A guard keeps a decided verdict. `RunSummary.stoppedBy` is `tokenBudget`, `runTimeout`, `maxErrors`, `signal` or `error`, set only when that cause changed what ran: it kept a case or a trial from starting, or a guard (`runTimeoutMs`, `maxErrors`) cut a trial whose work had not settled. Work that settled before the guard fired keeps its result and sets no flag. A `filter` that throws stops new work (`stoppedBy: 'error'`) and records no event for its case; `runEval` finishes the run, then rethrows. `Run.runCase` takes an optional case-only `AbortSignal`. A call that fails up front (a duplicate id, an id outside the dataset, a call after `finish()`) does not mark the run.

#### The config of a run

`config` records the settings under test; core neither applies nor stores them. It must be a plain JSON object, and a member that JSON would drop (`undefined`, a function, a symbol) is refused. `RunStarted` holds a copy as `config`, with `configHash` (`sha256:` plus the hash of the canonical JSON). Keep secrets out of it. The CLI groups and compares runs by it.

### Outcomes

`TrialOutcome` is `pass | fail | error`; `CaseOutcome` adds `skip | xfail | xpass`; `CheckOutcome` is `pass | fail | error | skip`.

| Subject | Outcome rule                                                                                                                                                                                                  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trial   | `pass` when every score passes; `fail` when a score fails or code throws a non-infrastructure value; `error` for infrastructure, a timeout, an abort or trialkit misuse.                                      |
| Case    | `pass` or `fail` when the counted trials decide the policy; `error` when no verdict can be reached; `skip` for a mark, filter, budget, signal or `ctx.skip`; `xfail` and `xpass` transform a decided verdict. |

A non-infrastructure throw from a task, scorer, set check or test body is a quality `fail`; an infrastructure signal or a misuse error is an `error`, never a pass or a fail. A case that skips later keeps its trial counts. `RunSummary.ok` is false for a failure, an error, an early stop, a run with no case verdict, or a partial check that a case caused by skipping while it ran. [Set checks](#set-checks) lists the outcome rules of a check.

#### When a case stops

A decided verdict stands, whatever ends the case later (error trials, a guard, an abort, `finish()`, `ctx.skip`): with `verdict: 'all'`, `trials: 3` and `earlyStop: false`, a `fail` then an `error` is a `fail`. A runner feature that core refuses is the exception: it ends the case in `error` even after a decided verdict. An open verdict takes its outcome from the cause:

| Cause                                                                                           | Outcome | Reason                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `error` trials outnumber `errorRetries`, even when a guard also fired                       | `error` | The error of the last trial, `<name>: <message>`. An abort that ended the last retry shows as `AbortError: ...`.                                                                       |
| A run guard (`runTimeoutMs`, `maxErrors`) or the token budget keeps another trial from starting | `skip`  | `<cause> before the verdict`: the cause is `run timed out after <n> ms`, `error limit of <n> reached` or `token budget of <n> reached`. A case that did not start has the cause alone. |
| The run signal aborts                                                                           | `error` | `run aborted before the verdict` (`stoppedBy` is `'signal'`).                                                                                                                          |
| The signal of `runCase` aborts                                                                  | `error` | `case aborted before the verdict` (no `stoppedBy`).                                                                                                                                    |
| `finish()` ends the run while the case runs                                                     | `error` | `run finished before the verdict`. Nobody records that result.                                                                                                                         |
| A trial calls `ctx.skip(reason)` (`pytest.skip(reason)` in pytest)                              | `skip`  | The reason of the call.                                                                                                                                                                |

- `; last error: <name>: <message>` follows an abort or `finish()` reason only when the last recorded trial ended in `error`; an error that a later trial superseded is not in the reason.
- A `skip` after some trials keeps their counts. The trial that called `ctx.skip` is not counted, has no `TrialCompleted` event and starts no later trial; its tokens count toward `summary.usage` and `tokenBudget`. It never sets `stoppedBy` and is never an `error` trial.

### Set checks

`rate({ name, where?, over? })` builds a `SetCheck` with `atLeast(threshold)` for an absolute requirement or `notWorseThan({ passes, n })` for a baseline. `tag(name)` returns a `CasePredicate` for tagged cases.

| `RateOptions` field  | Default               | Meaning                                                                               |
| -------------------- | --------------------- | ------------------------------------------------------------------------------------- |
| `name`               | Required              | Unique check name.                                                                    |
| `where`              | All non-skipped cases | Cases covered by the check.                                                           |
| `over`               | `'cases'`             | `'cases'` counts passing decided cases; `'trials'` counts passing counted trials.     |
| `atLeast(threshold)` | Required              | A number from 0 through 1. The check data has the counts and the 95% Wilson interval. |

`notWorseThan` needs baseline counts with integers `0 <= passes <= n` and `n >= 1`. It fails only when the whole 95% Newcombe interval of the change is below zero; its data includes both counts and the interval. These intervals assume independent observations. Use the same slice and measurement for both runs. `over: 'trials'` is refused when `earlyStop` is true and `trials` exceeds 1: stopping changes the weights of cases. Use `earlyStop: false` for fixed trials.

Case rates suit must-pass slices but a majority or other saturating verdict can mask trial-rate drift. Trial rates can detect that drift with fixed trials; neither check removes correlation between repeated trials.

A check runs after all cases of its eval. Core decides these outcomes before it calls `evaluate`, and the first row that applies wins:

| Situation                                                                                                                                                                    | Outcome and reason                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| No case is covered: none matches `where`, or every match has a `skip` mark (left out by design)                                                                              | `error`, `no cases match`: a misconfigured check, not a quality result                                                  |
| A covered case has no result or ended in `skip` (a name filter, a shard, a runner skip, `filter`, `ctx.skip`, the token budget, or a random order that runs the check first) | `skip`, or `fail` with `partialChecks: 'fail'`, for a CI job that requires every check; `partial: <k> of <n> cases ran` |
| A covered case ended in `error`                                                                                                                                              | `error`, `<k> of <n> cases errored`: its quality is unknown                                                             |
| Every covered case ended in `xfail` or `xpass`                                                                                                                               | `skip`, `every covered case is xfail or xpass`                                                                          |

Otherwise `evaluate` gets the covered `pass` and `fail` cases (`xfail` and `xpass` cases do not count in a rate: their status is known and reported per case). A `where` that throws, or an `evaluate` that throws an infrastructure value, ends the check in `error` (`the check threw: <message>`); any other thrown value is a `fail` with its message as the reason. A returned result that is not a valid score is an `error`. A check reads the case results that the adapter recorded in the same process, so it does not depend on test order: a check that runs too early is `skip` (partial).

### Errors

| Export                                     | Contract                                                                                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infrastructureError(message, { cause? })` | Returns an `Error` named `InfrastructureError`, for an outage that your code identifies, such as a client that reports an HTTP failure as a plain error. |
| `isInfrastructureError(value)`             | Detects that brand and the known infrastructure shapes, safely and across realms and package copies.                                                     |

The classifier recognizes timeouts, aborts, connection errors, exhausted SDK retries, network codes, `TypeError: fetch failed`, and an integer HTTP `status` or `statusCode` of 400–599 on an error or its `response`. It follows `cause`, `lastError` and `errors` breadth-first, for at most three links and 64 values. [The contract](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md#error-classification) has the exact list.

### Results

| Export        | Contract                                                                                                                   |
| ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `RunResult`   | `runId`, `evalName`, `datasetId`, `datasetHash`, ordered `cases` and `checks`, `summary`, and non-fatal `reporterErrors`.  |
| `RunSummary`  | Outcome counts, `ok`, `durationMs`, aggregate `usage`, optional `usageBy` and optional `stoppedBy`.                        |
| `CaseResult`  | `caseId`, tags, outcome, optional reason and input hash, trials, and pass, failure and error counts.                       |
| `TrialResult` | Trial number, outcome, scores, duration, attachments, optional usage, `usageBy`, spans, metrics, trace id and `ErrorInfo`. |
| `CheckResult` | Name, outcome, optional value, reason and JSON data.                                                                       |
| `Attachment`  | Name and JSON value.                                                                                                       |
| `ErrorInfo`   | Error name, message, optional stack, and an optional cause chain.                                                          |

### Events and reporters

Every `TrialkitEvent` has `schemaVersion`, `runId` and an ISO-8601 `time`. Events for one run begin with `RunStarted`, keep each reporter's order and end with `RunCompleted`; concurrent cases can interleave.

| Export            | Event or contract                                                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RunStarted`      | Eval, dataset id, hash and size, library version, resolved policy, labels, optional config and config hash.                                                                                  |
| `CaseStarted`     | Case id and tags.                                                                                                                                                                            |
| `TrialStarted`    | Case id and trial number.                                                                                                                                                                    |
| `TrialCompleted`  | `TrialResult` without attachments, plus the case id.                                                                                                                                         |
| `AttachmentAdded` | Event type `'Attachment'`, with case id, trial, name and value.                                                                                                                              |
| `CaseCompleted`   | Case outcome, optional reason and input hash, and counts.                                                                                                                                    |
| `CheckCompleted`  | A `CheckResult`.                                                                                                                                                                             |
| `RunCompleted`    | The `RunSummary`.                                                                                                                                                                            |
| `Reporter`        | `onEvent(event)` and optional `close()`. `close()` runs once per run after its last event, unless the event queue times out. A reporter error is recorded once and never changes an outcome. |
| `SCHEMA_VERSION`  | `1`; bump it only for a breaking event-shape change. Readers must ignore unknown fields.                                                                                                     |

`time` comes from a monotonic clock (`performance.timeOrigin` plus `performance.now()`), so a changed system clock cannot reorder events. The schema does not require `summary.usage`, so a reader must accept a `RunCompleted` without it, although `RunSummary` always has `usage` in TypeScript.

A reporter runs beside the trials, on the same thread: an `onEvent` that blocks it (a synchronous call) delays the trials, and their time limits keep running. After the run finishes, a reporter gets `trialTimeoutMs` (120 s when that is shorter) to finish its queued events and `close()`; `runTimeoutMs` bounds case execution, not reporter closing. A timeout appears in `reporterErrors` and changes no outcome: check `reporterErrors` as well as `summary.ok`.

| Export or option                                                   | Default                                    | Contract                                                                                                    |
| ------------------------------------------------------------------ | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `ConsoleReporterOptions` / `consoleReporter({ write?, verbose? })` | `write`: `console.log`; `verbose`: `false` | Prints a run summary and the non-passing cases. `verbose` also prints passing cases and bounded trial logs. |
| `jsonl(sink)`                                                      | —                                          | Writes one JSON event plus a newline through a `LineSink`. It keeps no per-run state.                       |
| `LineSink`                                                         | `close`: absent                            | `write(line)` and optional `close()`. A shared sink must tolerate one close per run.                        |

### Model port

| Export                       | Contract                                                                                                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ModelClient`                | `id` is `<provider>:<model>`; `generate(request, signal?)` resolves to a `ModelReply`.                                                                                       |
| `ModelMessage`               | `role` is `system`, `user` or `assistant`; `content` is text.                                                                                                                |
| `ModelRequest`               | Required `messages`; optional `jsonSchema` (`{ name, schema }` for a provider with structured output), `temperature` and `maxOutputTokens` (provider settings). No defaults. |
| `ModelReply`                 | `text`, the provider-reported `model`, optional parsed `json`, and optional `TokenUsage`.                                                                                    |
| `fromFunction(id, generate)` | Makes a `ModelClient` from an application or test function.                                                                                                                  |

### Streaming

`fromStream(stream, collect)` makes a `Task` from `(input, ctx) => AsyncIterable<chunk>`. It reads the chunks in order, records `firstChunkMs` after the first chunk, stops reading on `ctx.signal`, tells the source to return without waiting for its answer (a stuck source may never give one), and calls `collect(chunks)` once at the end. A synchronous iterable is invalid.

`withUsage(task, usage)` wraps a `Task`, calls `usage(output)`, records its `UsageInput`, and returns the unchanged output.

### Agent spans

`Span` records a finished agent operation without an OpenTelemetry dependency or a global tracer.

| Export                            | Contract                                                                                                                                                                                                                            |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Span`                            | A non-empty `name`, a unique 1–64-character `spanId`, JSON `attributes` and `status: 'ok' \| 'error'`; optional `parentSpanId`, `start` and `end`. A parent is recorded first; times are non-negative, trial-relative milliseconds. |
| `SpanAttributes`                  | A readonly JSON key and value mapping, including GenAI semantic-convention keys.                                                                                                                                                    |
| `toolCalls(spans)` / `ToolCall`   | Projects `execute_tool` spans in record order: name, arguments, result, span id, index and an optional error flag. An absent attribute and a JSON `null` both read `null`; `hasArguments` and `hasResult` tell them apart.          |
| `modelCalls(spans)` / `ModelCall` | Projects `chat` and `generate_content` spans in record order: name, model, span id and index.                                                                                                                                       |

`ctx.span` snapshots valid input. A trial accepts at most 1,000 spans and 1,048,576 UTF-8 bytes ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/agent-spans.md)). Captured tool arguments, results and messages can be sensitive.

`spansOfAiSdk(result)` of `@trialkit/core/ai-sdk` converts the steps of a completed AI SDK v6 or v7 `generateText` result, or of a consumed `streamText` result, to spans. It returns a promise; record each span with `ctx.span`. It needs no AI SDK package, and content capture is opt-in.

#### OpenTelemetry import

`spansOf(readableSpans, options?)` of `@trialkit/core/otel` converts finished SDK spans that you collected. It reads no global provider and needs no OpenTelemetry package.

| Export or option            | Default | Contract                                                                                                                                                            |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SpanContext`               | —       | `traceId` and `spanId`.                                                                                                                                             |
| `ReadableSpan`              | —       | A finished span: `name`, `spanContext()`, optional `parentSpanContext`, `startTime` and `endTime` tuples, `status`, `attributes` and `ended`.                       |
| `SpansOfOptions` / `origin` | Omitted | `origin` is finite epoch milliseconds. With it, `start` and `end` are trial-relative; without it, both are omitted.                                                 |
| `spansOf`                   | —       | Needs one trace, validates ids, times and status, puts parents before children, detaches parents that you did not collect, and ignores resources, events and links. |

### Statistics

| Export                   | Contract                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------- |
| `Interval`               | `{ low, high }`.                                                                        |
| `Rate`                   | `{ passes, n }`.                                                                        |
| `RateDifference`         | An `Interval` plus `difference` (`a - b`).                                              |
| `wilson(passes, n)`      | The 95% Wilson interval; `n = 0` gives `{ low: 0, high: 1 }`.                           |
| `rateDifference(a, b)`   | The 95% Newcombe hybrid interval for independent rates; each `n` must be positive.      |
| `passAtK(passes, n, k)`  | Estimate the chance that at least one of `k` trials passes.                             |
| `passHatK(passes, n, k)` | Estimate the chance that all `k` trials pass.                                           |
| `passRates(results)`     | `{ cases, trials }` for decided `pass` and `fail` cases only. `rate()` counts the same. |

`wilson` and `rateDifference` throw a `RangeError` (Python: `ValueError`) for counts that are not whole numbers with `0 <= passes <= n`. `passRates` counts the passing trials out of the counted trials of the decided cases; a case that ended in `error`, `skip`, `xfail` or `xpass` is in neither count, and neither are its trials.

`passAtK` and `passHatK` sample without replacement. They require whole numbers `0 <= passes <= n`
and `1 <= k <= n`, and throw `RangeError` otherwise. Do not apply them to multi-trial cases with
early stop: the stopping rule biases the sample. The CLI `--k` option refuses those estimates.

### JSON values

Dataset fields, config, attachments, and score and check data must be JSON: plain objects, arrays, strings, finite numbers, booleans, `null`, and `toJSON` values such as `Date`. A class instance, `Map`, `bigint`, non-finite number or cycle is refused. A JSON text has at most 500 levels of arrays and objects, and the event around a value uses some of them: an attachment, a config or a set-check `data` has at most 499 levels, a scorer `data` 497 and a case field 498 ([levels](https://github.com/lzehrung/trialkit/blob/main/spec/values.md#values-that-are-not-json)). The dataset and config hashes also refuse lone surrogates; attachments and score data keep them.

### Cases from rows

`casesFromRows(rows, options)` validates case rows that your app already has (a database, an API) with the rules of [`readCases`](#cases-from-a-file), and returns `EvalCase<unknown, unknown>[]` in row order. It reads no file and does not change `rows`: a case is a new object that shares its values with its row. An optional field that is `null` counts as not given.

| `options` field | Default  | Meaning                                                                                                  |
| --------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `source`        | Required | A non-empty string that says where the rows came from: a file path, `tickets-api` or a table name.       |
| `lines`         | None     | One positive integer per row: the line of the row in the source. Without it, messages give a row number. |

```ts
import { casesFromRows } from '@trialkit/core';

const cases = casesFromRows(await db.query('select * from eval_cases'), {
  source: 'eval_cases table',
});
```

A problem throws a `TypeError`: `<source>:<line>: <reason>` with `lines`, or `<source>: row <n>: <reason>` without them (`n` counts from 1). Rows that are not an array, or are empty, throw `<source>: cases must be an array` or `<source>: no cases` ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-rows)).

### Node files

The `@trialkit/core/node` subpath uses file APIs and works in Node.js, Bun and Deno.

| Export                                        | Contract                                                                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `RunFileOptions`                              | Exactly one non-empty `{ dir }` or `{ path }`. A directory gets one exclusive file per run; a path must not exist.        |
| `jsonlFile(options)`                          | A `Reporter` that writes one JSON Lines file per run.                                                                     |
| `runFileOpener(options, reporter, extension)` | Validates file options once and returns an exclusive `FileHandle` opener for a custom file reporter.                      |
| `withDefaultReporters(options)`               | Adds `jsonlFile({ dir: 'eval-results' })` when `reporters` is absent, `undefined` or `null`; `reporters: []` stays empty. |

A directory gets `<slug>.<run id>.<extension>`. The slug is the eval name with each run of characters other than Unicode letters, digits, `_`, `.` and `-` replaced by `-`, cut to 100 code points. The run id already makes the name unique, and long names hit path limits.

#### Cases from a file

`readCases(path)` reads one UTF-8 `.jsonl` or `.csv` file into ordered `EvalCase<unknown, unknown>[]`; it has no options. JSON Lines needs `id` and `input` and accepts `expected`, `tags`, `metadata`, `skip` and `xfail`. CSV needs the columns `id` and `input`; `expected` and semicolon-separated `tags` are optional, an empty cell is absent, and other columns become string metadata. An invalid, empty or duplicate row throws a `TypeError` with the path, the physical line and the reason; an unreadable file throws an `Error` that names the path, with the system error as its cause ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-a-file)).

#### Reading JSON Lines files

`readRuns(paths, options?)` returns an `AsyncIterable<FileRuns>`. It takes non-empty file paths, scans `.jsonl` files below named directories at any depth, reads each physical file once, and reports bad lines in `problems` instead of stopping. A named path that does not exist throws when the iteration starts. The [run-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md) has the line, schema and duplicate-run rules.

`FileRuns` has `file`, fresh `runs` and `problems`. A `ReadRun` has `runId`, `events` (every `TrialkitEvent` except `Attachment`, typed `ReadEvent`, beginning with `RunStarted`), the selected `attachments` and `complete`. A `ReadProblem` has `reason` and an optional one-based `line`.

| `ReadRunsOptions` field | Default | Meaning                                                                                                                                         |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`                 | None    | `(event) => reason \| undefined`; a rejected event becomes a line problem.                                                                      |
| `attachments`           | None    | Attachment names to keep; other attachments are omitted.                                                                                        |
| `runIds`                | All     | Non-empty run ids to include; an empty list selects none. A run id that it leaves out is omitted silently, before the event fields are checked. |

### Utilities

The runtime-neutral `@trialkit/core/util` subpath exports these helpers. The root entry does not.

| Export                                                                       | Contract                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `canonicalJson(value)`                                                       | Canonical JSON (UTF-16-sorted keys, ECMAScript numbers); throws for a value that is not JSON.                                                                                                                                                                  |
| `sha256Hex(text)`                                                            | Resolves to the SHA-256 of UTF-8 text, as 64 lowercase hexadecimal characters.                                                                                                                                                                                 |
| `Html`, `html`, `raw(text)`                                                  | `html` is a template tag that escapes `&`, `<`, `>`, `"` and `'`, joins arrays, omits `false`, `null` and `undefined`, and keeps `Html` fragments. `raw` marks trusted text as `Html`: never pass it untrusted data. `.text` and `toString()` give the markup. |
| `trimText(text)`                                                             | Trims ECMAScript whitespace: U+FEFF yes, U+0085 and U+001C–U+001F no.                                                                                                                                                                                          |
| `jsonLevels(value)`                                                          | The levels of arrays and objects in a JSON value: none for a scalar, one for `[]`, two for `[[]]`.                                                                                                                                                             |
| `MAX_CASE_FILE_DEPTH`, `caseRowTooDeep(row)`                                 | The case-file depth limit (64), and whether a row exceeds it, counting the document and its `cases` array.                                                                                                                                                     |
| `describeValue(value)`                                                       | Total, JSON-like text for messages, clipped to 200 characters.                                                                                                                                                                                                 |
| `errorMessage(value)`                                                        | A thrown value's string `message`, else `describeValue(value)`; works across realms.                                                                                                                                                                           |
| `misuseError(message, { cause? })`                                           | A `TypeError` that core records as an `error`, for an invalid dataset or option that a scorer finds.                                                                                                                                                           |
| `isPlainObject(value)`                                                       | True for object literals, null-prototype objects and their cross-realm equivalents; false for arrays, classes and built-ins.                                                                                                                                   |
| `validateSpans(value, label?)`                                               | Immutable snapshots of a valid span list, else a misuse error that starts with `label` (default `ctx.span`).                                                                                                                                                   |
| `LOG_ATTACHMENT`, `LogEntry`, `isLogEntry(value)`, `formatLogs(attachments)` | The v1 log attachment name, payload type and payload validator, and a formatter for bounded diagnostic lines.                                                                                                                                                  |
| `MAX_LOGS`, `MAX_LOG_BYTES`                                                  | The most log entries (1,000) and combined payload bytes (262,144) per trial.                                                                                                                                                                                   |
| `MAX_TIMER_MS`                                                               | The longest delay that `setTimeout` takes: 2,147,483,647 ms.                                                                                                                                                                                                   |
| `percent(fraction)`                                                          | A fraction as a percentage with one decimal: `0.855` is `85.5%`.                                                                                                                                                                                               |
| `scoreInterval(rate, n)`                                                     | The 95% score interval for a rate and effective sample size; used for case-clustered pairwise estimates.                                                                                                                                                       |
| `plural(count, noun)`                                                        | The count and the noun, with an `s` unless the count is 1: `1 case`, `2 cases`.                                                                                                                                                                                |
| `requireText(path, value)`                                                   | Throws a `TypeError` `<path> must be a non-empty string, got <value>` unless the value is a non-empty string.                                                                                                                                                  |
| `validateLabels(labels)`                                                     | Throws a `TypeError` unless the labels are absent or an object of strings.                                                                                                                                                                                     |

## Runner adapters

**For adapter authors.** `@trialkit/core/adapter` is runner-neutral. Declare one runner test for every `SuiteTest` in order, call `select()` before a test starts when the runner knows its selection, await each `run()`, map its `TestReport`, and call `close()` from an unbounded after-tests hook. `close()` aborts a trial that still runs (a test that the runner abandoned). Disable the runner's retries, timeouts and test reordering: trialkit owns repeats, per-trial timeouts and the final set-check test.

`startRun(definition, options?)` starts a run for an adapter. Its `Run<I, E>` exposes `id`, `runCase` and an idempotent `finish`.

### Suites

| Export                                                              | Contract                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createSuite(definition, options = {}, caller = createSuite)`       | Creates a definition-form `Suite`, validates at declaration, and starts the run at the first test.                                                                                                                                                                 |
| `createTestSuite(name, options, declare, caller = createTestSuite)` | Creates a test-form `Suite`; `declare` receives `EvalIt`.                                                                                                                                                                                                          |
| `Suite`                                                             | `name`, ordered `tests`, `select(names)` and `close()`. `close()` rejects for a reporter error, an incomplete run, a failed check whose test did not run, a partial check that running skips caused, or a `tokenBudget` that counted no token.                     |
| `SuiteTest`                                                         | A case id or `set checks`, an optional `mode: 'only' \| 'skip'`, and a one-shot `run(signal?, hooks?)`.                                                                                                                                                            |
| `TestReport`                                                        | `{ status: 'pass'; warning? }`, `{ status: 'skip'; message }` or `{ status: 'fail'; error }`; a case report also has its outcome, trial-count text and, for a failed case, bounded logs.                                                                           |
| `createTrialHooks(options)`                                         | Builds the shared assertion-count and snapshot checks. Options: `getState()` (the runner's `expectedAssertionsNumber`, `isExpectingAssertions` and `snapshotState`), `resetAssertions()`, and the optional `withinTrial` and `refused()`, which default to absent. |

`caller` is the adapter function that the app called (`evalSuite`, `describeEval`): a failure that has no frame in the app's code gets that call's frames, so the runner points at it.

A runner reports `pass` as a pass; `fail` and `error` as a failure (an `error` throws an infrastructure error); `skip` and `xfail` as a skip with the reason; and `xpass` as a pass with a warning. The `set checks` test fails for a failed or errored check, skips when every check skips, and otherwise passes (with a warning for partial skips).

`SuiteOptions` is `StartRunOptions` without `signal`, plus `name` and `concurrency`. `createSuite` has no default reporter: call `withDefaultReporters` when the adapter wants the standard file output.

| `SuiteOptions` field | Default   | Meaning                                                                                                                                  |
| -------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `name`               | Eval name | Runner suite name.                                                                                                                       |
| `concurrency`        | `1`       | Definition form only: case concurrency, an integer of at least 1 or `Infinity`.                                                          |
| `reporters`          | None      | As in [Running and options](#running-and-options); `withDefaultReporters` changes an omitted value to `eval-results/` JSON Lines output. |
| `trialTimeoutMs`     | `120000`  | As in [Running and options](#running-and-options).                                                                                       |
| `runTimeoutMs`       | Off       | As above.                                                                                                                                |
| `maxErrors`          | Off       | As above.                                                                                                                                |
| `filter`             | All cases | As above.                                                                                                                                |
| `labels`             | `{}`      | As above.                                                                                                                                |
| `config`             | None      | As above.                                                                                                                                |
| `partialChecks`      | `'skip'`  | As above.                                                                                                                                |
| `tokenBudget`        | No budget | As above.                                                                                                                                |

`EvalOptions<I, O>` powers `createTestSuite`: `SuiteOptions` without `concurrency`, plus a required `task`, optional `checks` (default none) and the `TrialPolicy` fields with their defaults. `CaseMarks` has optional `tags`, `metadata`, `skip` and `xfail`, all absent by default. `EvalTestBody<I, O>` receives an `EvalTestContext<I, O>`: a `TrialContext` plus `run(input)` and `score(scorer, output, expected?)`. `score` takes the output type of its scorer, so a body can score evidence that it builds from the result of `run`. Await both promises. In TypeScript, `run(input)` starts the task at the call; in Python it starts when awaited.

| Export           | Contract                                                                                                       |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `EvalIt<I, O>`   | Declares `it(name, body)`, marks, `for(rows)`, `only` and `skip`; names become case ids.                       |
| `MatcherContext` | The matcher bridge for adapters: `score` follows the same pipeline; `reject` creates a misuse error.           |
| `TrialHooks`     | Optional `withinTrial(matcher, body)` and `afterTrial()`; with no hooks, core calls the body directly.         |
| `RefusedFeature` | `'expect.soft' \| 'expect.assertions' \| 'snapshot'`; return one from `afterTrial` to end the case in `error`. |

`createEvalMatchers()` of `@trialkit/core/node` creates an opt-in `toPass` matcher and its `withinTrial` hook. Call it once per adapter copy, so that concurrent and timed-out trials keep separate matcher contexts.

The Python twin is `trialkit.core.adapter`; [pytest-trialkit](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) documents its runner integration.
