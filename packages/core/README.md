# @trialkit/core

A dependency-free engine for LLM evals: it repeats each case, decides a verdict, keeps outages separate from quality failures, and emits JSON Lines events.

## Install

```sh
npm install --save-dev @trialkit/core
```

Node.js 22.23.4 or later and TypeScript 5.4 or later. No dependencies. The root entry is smoke-tested on Bun 1.3.14 and Deno 2.3.1; file APIs are only in [`@trialkit/core/node`](#node-files).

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

| Export                    | Contract                                                                                                                                                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EvalDefinition<I, O, E>` | `name`, `dataset`, `task` and at least one uniquely named `Scorer`; optional `checks` and the `TrialPolicy` fields. Each scorer must take every output of the task: a `string` scorer for a task that can return `null` is a type error. |
| `Dataset<I, E>`           | A non-empty readonly `cases` list. `id` defaults to the eval name and is not in the dataset hash.                                                                                                                                        |
| `EvalCase<I, E>`          | A unique, non-empty `id`, an `input`, and the optional fields below. Unknown fields are rejected.                                                                                                                                        |
| `Task<I, O>`              | `(input, ctx) => O \| Promise<O>`; call the path that production uses.                                                                                                                                                                   |
| `Scorer<I, O, E>`         | A non-empty `name` and `version`, and `score(args)`. Change `version` when the logic changes.                                                                                                                                            |
| `ScoreArgs<I, O, E>`      | `evalCase`, `output`, `ctx` and `spans`. Core always supplies `spans`; direct calls of a scorer may omit it.                                                                                                                             |
| `ScoreValue` / `Score`    | `value`, `pass`, optional `reason` and optional JSON `data`; a recorded `Score` adds the scorer's `name` and `version`. A scorer value is 0–1; a set-check value is any finite number.                                                   |
| `SetCheck`                | A unique `name`, optional `where` (a `CasePredicate`: `(evalCase) => boolean`; a falsy result excludes the case; default: all non-skipped cases) and `evaluate(results)`. See [Set checks](#set-checks).                                 |

Core snapshots accepted scorer and set-check `data`, preserving object property order; later mutations cannot rewrite it. An unreadable result (a throwing getter or serialization hook) is misuse, not a counted failure. A scorer's own `TypeError` remains a quality failure.

| `EvalCase` field | Default | Meaning                                                                                    |
| ---------------- | ------- | ------------------------------------------------------------------------------------------ |
| `expected`       | None    | Value that scorers receive.                                                                |
| `tags`           | None    | String tags; `tag()` selects them.                                                         |
| `metadata`       | None    | String, finite-number or boolean labels (`Metadata`).                                      |
| `skip`           | None    | Non-empty reason; the case does not run.                                                   |
| `xfail`          | None    | Non-empty reason; a failed verdict becomes `xfail`, and a passing verdict becomes `xpass`. |

Each definition-form trial gets a fresh copy of the case `input`: plain objects, and arrays whose prototype is exactly `Array.prototype`, with property descriptors kept and accessors left uncalled. Anything else (array subclasses, class instances, `Date`, `URL`, `Buffer`) is shared and not traversed, so a task or scorer that mutates it changes the dataset and what later trials see.

#### `TrialContext`

| Member                | Contract                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| `caseId`, `trial`     | Case id and one-based trial number.                                                                 |
| `signal`              | Aborts on run cancellation, trial timeout or trial end; pass it to work that can wait.              |
| `traceId`             | Optional string recorded with the trial; assign `undefined` to clear it.                            |
| `attach(name, value)` | Snapshots JSON data into an `AttachmentAdded` event; `undefined` becomes `null`. `run` is reserved. |
| `log(message, data?)` | Emits a bounded trial log with optional JSON `data` (`null` and `undefined` omit it).               |
| `span(span)`, `spans` | Adds a validated finished span; reads the immutable recorded spans ([Agent spans](#agent-spans)).   |
| `addUsage(usage)`     | Adds finite, non-negative token usage and USD cost; counts are rounded.                             |
| `metric(name, value)` | Records a finite number under a string name; the last value for a name wins.                        |
| `skip(reason)`        | Ends the open case as `skip`; usage already added still counts.                                     |

Calls and assignments after a trial ends do nothing, except that `skip` still throws.

`TokenUsage` has optional `inputTokens`, `outputTokens`, `cachedInputTokens`, `reasoningTokens` and `cost`. `UsageInput` also takes the AI SDK fields `inputTokenDetails.cacheReadTokens` and `outputTokenDetails.reasoningTokens` (a detail must be an object); `UsageBy` has optional `task` and `scorers` totals. A `null` field is absent. `addUsage` treats a non-object, and a non-empty object with no usage field, as misuse; an empty object records nothing.

Only reported contributions affect usage totals. A task-free or no-usage trial keeps known cost and token details; an explicit zero-token call without details makes those details unknown.

`withUsage` requires a synchronous picker that returns a plain `UsageInput`. Async functions and returned thenables are misuse; await asynchronous work in the task.

A built-in trial-rate check needs every requested counted observation, even after a case verdict is decided. Missing observations make the check partial (`partialChecks`), report actual/requested counts and keep the run non-OK.
An incomplete trial sample fails the checks test when it reports failure; otherwise suite close fails, even when the checks test was not selected.

A runtime skip outside a check's slice does not make its deliberate selection non-OK. Only skips covered by a partial check count.

Completed case identities, verdicts, counts and trial lists are read-only. Their runtime objects are frozen before `runCase` returns or a set check reads them.
Recorded score data, score lists, attachments, metrics, usage and error diagnostics are immutable too; writing through a completed result cannot change a later check or queued reporter.
The [Python core](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#outcomes-and-results) instead gives each consumer its own copy, with ordinary dict and list values.

Core checks the effective deadline and stop signal before each task and scorer callback starts. A synchronous scorer cannot start a later scorer after it cuts the trial.

A set-check callback error does not abandon reporter finalization. Python callback-raised cancellation is infrastructure in `evaluate` and misuse in `where`; caller cancellation still propagates.
Python scorer-initiated cancellation is a sticky infrastructure error, even when caught by a body, and stops unfinished scorer siblings. Caller and suite cancellation keep their own propagation rules.

Set-check `evaluate` and `readRuns`'s `check` are synchronous. Async declarations fail early; returned thenables are observed and refused as misuse. Return a plain score, or a reader reason string/`undefined`.

Usage updates stage the total and every source before committing. A source overflow cannot add refused tokens to the summary or token-budget counter.
`addUsage` reads each field once, including prototype getters, and shares one normalized contribution between total and source counters. An unreadable field is misuse and changes neither counter.

Score data and attachment validation record the checked snapshot, not a second read of user fields. Python reads each member once and preserves source key order.

Config serialization hooks run once per started run. The materialized root must be an object; nested `Date` and other supported hooks keep their JSON values. The recorded snapshot determines `configHash`.

Text scorer case and trim flags require booleans at creation. Pass `false`, not the string `"false"`.

Cumulative usage and attribution sums must stay finite. An overflowing contribution is refused atomically as misuse. A trial-to-run overflow makes its case an error, even after a decided verdict, omits the refused usage and retains earlier totals. It stops running and later work. `stoppedBy: 'error'` is set only when work was cut or prevented; a refusal in the last requested work has no stop flag.
This also applies when a trial reports usage and then calls `ctx.skip()`: refused aggregate usage records a misuse error trial, not a skip, and the case completes in `error`.
That error trial retains its recorded attachments and logs, metrics, trace id and finished spans.
Its recorded duration is clamped to zero if the clock moves backwards.

A log entry (a `trialkit.log.v1` attachment) has a one-based sequence and a trial-relative offset rounded to the nearest microsecond. An entry is at most 8 KiB; a trial accepts at most 1,000 entries and 256 KiB in total; an invalid or excess entry is misuse ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/trial-logs.md)). Log data can hold secrets: redact it first.

#### `TrialPolicy`

Policy counts must fit finite doubles so `RunStarted.policy` is valid JSON. Python also refuses integers beyond that range before reporters or tasks start.

A reporter's optional `close` must be a function when present and not null. Invalid values fail before reporter events or task work starts.

History directory discovery ignores nonregular entries such as named pipes and links to them. Broken or unreadable targets still produce file problems.

Directory readers collect paths without passing a whole listing as function arguments. They sort once and read each real file once, including when input directories repeat.

`jsonlFile` works in Node.js, Bun and Deno without a global Node `Buffer`; partial UTF-8 writes still resume by byte offset.

A trial-rate check refuses a requested observation total beyond the finite-double range as misuse. Only eligible `pass`/`fail` cases contribute; `xfail`/`xpass` cases are excluded, and a check covering only them skips. Use fewer cases or trials; no non-finite count is written to the history.

Test bodies and scorer callbacks recheck the effective deadline at actual dispatch, including a body delayed by an adapter hook. Work queued on time cannot start after the cut. The Python counterpart also rechecks returned awaitables: refused coroutines are closed, Tasks/Futures are cancelled and observed, and other awaitables are not awaited.

Config validation captures independent nested containers before dataset hashing. Later source changes cannot alter the recorded config or its hash.

`Verdict` is `'all' | 'majority' | { atLeast: number }`. A missing, `undefined` or `null` policy field takes its default.

| Field          | Default | Meaning                                                                              |
| -------------- | ------- | ------------------------------------------------------------------------------------ |
| `trials`       | `1`     | Maximum counted trials; an integer of at least 1.                                    |
| `verdict`      | `'all'` | Required passes: all, more than half, or `atLeast`. `atLeast` is 1 through `trials`. |
| `earlyStop`    | `true`  | Stop when the remaining trials cannot change the verdict.                            |
| `errorRetries` | `0`     | Extra trials after `error` outcomes. Errors do not count toward `trials`.            |

When early stop ends a failing case before its counted-trial limit, the case reason says `earlyStop ended the case`. Set `earlyStop: false` to request all counted trials.

### Running and options

- `runEval(definition, options?)` runs every case, finishes checks and reporters, and returns `Promise<RunResult>`. Cases can run concurrently; the trials of one case stay sequential.
- `RunOptions` is `StartRunOptions` plus `concurrency` (`runEval` only). Adapter authors use `startRun` and `Run` from [`@trialkit/core/adapter`](#runner-adapters).

`undefined` and `null` mean "not supplied". Core checks every option before work starts, and it throws, with a hint, for an unknown key.

| `StartRunOptions` / `RunOptions` field | Default   | Meaning                                                                                                                                             |
| -------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trialTimeoutMs`                       | `120000`  | Per-trial limit in milliseconds, 1 through 2147483647. A timeout is an `error`.                                                                     |
| `runTimeoutMs`                         | Off       | Whole-run case-execution limit in milliseconds, 1 through 2147483647.                                                                               |
| `maxErrors`                            | Off       | Stop after this positive number of error trials, retries included.                                                                                  |
| `reporters`                            | None      | `readonly Reporter[]` that receive the events.                                                                                                      |
| `filter`                               | All cases | `CasePredicate`; non-matching cases are `skip`. A throw stops the run, and `runEval` rethrows it. In `describeEval`, the case input is `undefined`. |
| `signal`                               | None      | `AbortSignal` for the run. Running trials error; work that could not start makes the run incomplete.                                                |
| `labels`                               | `{}`      | String-valued run labels recorded by `RunStarted`.                                                                                                  |
| `config`                               | None      | Plain JSON object recorded with a hash; see [The config of a run](#the-config-of-a-run).                                                            |
| `partialChecks`                        | `'skip'`  | Outcome when a covered case did not run: `'skip'` or `'fail'`.                                                                                      |
| `tokenBudget`                          | No budget | Positive limit for input plus output tokens that reach `addUsage`. Running trials finish; later work does not start.                                |
| `concurrency`                          | `1`       | `RunOptions` only: an integer of at least 1, or `Infinity`.                                                                                         |

In `describeEval`, the `filter` predicate gets a case with its id and marks but no input (`undefined`).
`filter` and set-check `where` are synchronous. Async functions are refused at creation; a returned promise or thenable is refused before truthiness conversion and its rejection is observed. Use a synchronous predicate.
Pass `controller.signal`, not an `AbortController`, as `signal`. Pass reporters in an array, such as `[reporter]`.
Python uses snake_case options (`early_stop`, `trial_timeout_ms`) and `ScoreValue(value, passed)`, not a score dictionary. Its unknown-keyword errors suggest close spellings.

`runCase` resolves the supplied ID to the registered dataset row. It ignores replacement input, expected answers and marks, so the verdict uses the hashed dataset.
Registration snapshots the ordered case rows, IDs and declared marks before hashing. For `evalSuite`, registration happens at declaration. Later edits to the caller's list or row fields cannot change dispatch, results or check coverage; `filter` and `where` still run at dispatch and check time.
Tags and metadata are copied before validation; the copy supplies the registered case. Metadata values must be strings, finite numbers or booleans. Validation rejects an own enumerable `toJSON` method and omits a non-enumerable one. It calls neither.

The fixed-trial safeguard applies across ESM and CommonJS imports of rate checks.

The JSONL file reporter completes short UTF-8 byte writes before writing the next event. Write failure closes the file and appears in `reporterErrors`.

A guard keeps a decided verdict. `RunSummary.stoppedBy` is `tokenBudget`, `runTimeout`, `maxErrors`, `signal` or `error`, set only when that cause changed what ran: it kept a case or a trial from starting, or a guard or caller signal cut a trial whose work had not settled. A caller abort that cuts work makes the run not `ok`, even after a decided case verdict and with no retries left. Work that settled before the abort keeps its result and sets no flag. A `filter` that throws stops new work (`stoppedBy: 'error'`) and records no event for its case; `runEval` finishes the run, then rethrows. `Run.runCase` takes an optional case-only `AbortSignal`. A call that fails up front (a duplicate id, an id outside the dataset, a call after `finish()`) does not mark the run.
A caller abort that cuts a running trial records `stoppedBy: 'signal'`, including trial one with no retries. An abort after all work settled adds no stop flag.

Suite `close()` aborts active cases before closing reporters and prevents later task or body calls. Python also waits for bounded async cleanup and for any run whose initialization has begun to finish its reporters. Calling `Run.finish()` alone does not cancel active cases.
Closing is the designed end of the suite, not caller cancellation: it adds no `stoppedBy: 'signal'`, including with concurrency above one. TypeScript look-ahead cases settle in `error` before `RunCompleted`; unfinished serial cases are not recorded.
Concurrent calls of the same suite test join one in-flight execution and get the same report. Later calls replay it.

Core checks the whole-run deadline before new work and when work settles, even if synchronous work blocked its timer. Settlement exactly at the deadline is on time. Later settlement stops the run, sets `stoppedBy: 'runTimeout'` and starts no scorer or later task.


#### The config of a run

`config` records the settings under test; core neither applies nor stores them. It must be a plain JSON object, and a member that JSON would drop (`undefined`, a function, a symbol) is refused. `RunStarted` holds a copy as `config`, with `configHash` (`sha256:` plus the hash of the canonical JSON). Keep secrets out of it. The CLI groups and compares runs by it.

### Outcomes

`TrialOutcome` is `pass | fail | error`; `CaseOutcome` adds `skip | xfail | xpass`; `CheckOutcome` is `pass | fail | error | skip`.

| Subject | Outcome rule                                                                                                                                                                                                                                                           |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trial   | `pass` when every score passes; `fail` when a score fails or code throws a non-infrastructure value; `error` for infrastructure, a timeout, an abort or trialkit misuse.                                                                                               |
| Case    | `pass` or `fail` when counted trials decide the policy; `error` when no verdict can be reached, including an interrupted, undecided case; `skip` for a mark, filter, budget, `ctx.skip` or a case that never started; `xfail` and `xpass` transform a decided verdict. |

A non-infrastructure throw from a task, scorer, set check or test body is a quality `fail`; an infrastructure signal or a misuse error is an `error`, never a pass or a fail. A case that skips later keeps its trial counts. `RunSummary.ok` is false for a failure, an error, an early stop, a run with no case verdict, or a partial check that a case caused by skipping while it ran. [Set checks](#set-checks) lists the outcome rules of a check.

#### When a case stops

A decided verdict stands, whatever ends the case later (error trials, a guard, an abort, `finish()`, `ctx.skip`): with `verdict: 'all'`, `trials: 3` and `earlyStop: false`, a `fail` then an `error` is a `fail`. A refused runner feature or cumulative usage are exceptions: they end the case in `error` even after a decided verdict. An open verdict takes its outcome from the cause:

| Cause                                                                                           | Outcome | Reason                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `error` trials outnumber `errorRetries`, even when a guard also fired                       | `error` | The error of the last trial, `<name>: <message>`. An abort that ended the last retry shows as `AbortError: ...`.                                                                       |
| A run guard (`runTimeoutMs`, `maxErrors`) or the token budget keeps another trial from starting | `skip`  | `<cause> before the verdict`: the cause is `run timed out after <n> ms`, `error limit of <n> reached` or `token budget of <n> reached`. A case that did not start has the cause alone. |
| The run signal aborts                                                                           | `error` | `run aborted before the verdict` (`stoppedBy` is `'signal'`).                                                                                                                          |
| The signal of `runCase` aborts                                                                  | `error` | `case aborted before the verdict` (no `stoppedBy`).                                                                                                                                    |
| `finish()` ends the run while the case runs                                                     | `error` | `run finished before the verdict`. Nobody records that result.                                                                                                                         |
| `ctx.skip(reason)` (`pytest.skip(reason)` in pytest), with accepted usage                       | `skip`  | The reason of the call.                                                                                                                                                                |

- `; last error: <name>: <message>` follows an abort or `finish()` reason only when the last recorded trial ended in `error`; an error that a later trial superseded is not in the reason.
- A normal `skip` after some trials keeps their counts. Its trial is not counted, has no `TrialCompleted` event and starts no later trial; accepted usage counts toward `summary.usage` and `tokenBudget`. The skip itself does not set `stoppedBy` and is not an error trial. The exception is aggregate usage overflow: core records `TrialCompleted` with outcome `error` and `errorClass: 'misuse'`, increments `errors`, and completes the case in `error` instead of skipping. The refused usage is omitted; `stoppedBy: 'error'` is set only if work was cut or prevented.

### Set checks

`rate({ name, where?, over? })` builds a `SetCheck` with `atLeast(threshold)` for an absolute requirement or `notWorseThan({ passes, n })` for a baseline. The name must be non-empty; when supplied, `where` must be a function, not `null`. `tag(name)` returns a `CasePredicate` for tagged cases.

| `RateOptions` field  | Default               | Meaning                                                                               |
| -------------------- | --------------------- | ------------------------------------------------------------------------------------- |
| `name`               | Required              | Unique check name.                                                                    |
| `where`              | All non-skipped cases | Cases covered by the check.                                                           |
| `over`               | `'cases'`             | `'cases'` counts passing decided cases; `'trials'` counts passing counted trials.     |
| `atLeast(threshold)` | Required              | A number from 0 through 1. The check data has the counts and the 95% Wilson interval. |

`notWorseThan` needs baseline counts with integers `0 <= passes <= n` and `n >= 1`. It fails only when the whole 95% Newcombe interval of the change is below zero; its data includes both counts and the interval. These intervals assume independent observations. Use the same slice and measurement for both runs. `over: 'trials'` is refused when `earlyStop` is true and `trials` exceeds 1: stopping changes the weights of cases. Use `earlyStop: false` for fixed trials.

Case rates suit must-pass slices but a majority or other saturating verdict can mask trial-rate drift. Trial rates can detect that drift with fixed trials; neither check removes correlation between repeated trials.

A check runs after all cases of its eval. Core decides these outcomes before it calls `evaluate`, and the first row that applies wins:

| Situation                                                                                                                                                             | Outcome and reason                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| No case is covered: none matches `where`, or every match has a `skip` mark (left out by design)                                                                       | `error`, `no cases match`: a misconfigured check, not a quality result                                                  |
| A covered case has no result or ended in `skip` (a name filter, a shard, a runner skip, `filter`, `ctx.skip`, the token budget, or a check that ran before the cases) | `skip`, or `fail` with `partialChecks: 'fail'`, for a CI job that requires every check; `partial: <k> of <n> cases ran` |
| A covered case ended in `error`                                                                                                                                       | `error`, `<k> of <n> cases errored`: its quality is unknown                                                             |
| Every covered case ended in `xfail` or `xpass`                                                                                                                        | `skip`, `every covered case is xfail or xpass`                                                                          |
| A built-in trial-rate check has too few counted trials for a decided case                                                                                             | `skip` or `fail`, as above; `partial: <observed> of <requested> trials ran`                                             |

Otherwise `evaluate` gets the covered `pass` and `fail` cases (`xfail` and `xpass` cases do not count in a rate: their status is known and reported per case). A `where` that throws, or an `evaluate` that throws an infrastructure value, ends the check in `error` (`the check threw: <message>`); any other thrown value is a `fail` with its message as the reason. A returned result that is not a valid score is an `error`. A check reads the case results that the adapter recorded in the same process. Run `set checks` last: it ends the run, and a case test that runs after it throws.

Missing trial observations keep the run non-OK even if a separate case did not run and the check shows a case-partial reason. The checks test reports a `fail` once. Otherwise suite close fails; if the check skipped, close names it and gives the observed/requested trial counts.


### Errors

| Export                                     | Contract                                                                                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infrastructureError(message, { cause? })` | Returns an `Error` named `InfrastructureError`, for an outage that your code identifies, such as a client that reports an HTTP failure as a plain error. |
| `isInfrastructureError(value)`             | Detects that brand and the known infrastructure shapes, safely and across realms and package copies.                                                     |

The classifier recognizes timeouts, aborts, connection errors, exhausted SDK retries, network codes, `TypeError: fetch failed`, and an integer HTTP `status` or `statusCode` of 400–599 on an error or its `response`. It follows `cause`, `lastError` and `errors` breadth-first, for at most three links and 64 values. [The contract](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md#error-classification) has the exact list and the cancellation rules for Python scorers.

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

| Export            | Event or contract                                                                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RunStarted`      | Eval, dataset id, hash and size, library version, resolved policy, labels, optional config and config hash.                                                                                                                                                 |
| `CaseStarted`     | Case id and tags.                                                                                                                                                                                                                                           |
| `TrialStarted`    | Case id and trial number.                                                                                                                                                                                                                                   |
| `TrialCompleted`  | `TrialResult` without attachments, plus the case id; optional `errorClass` for error outcomes.                                                                                                                                                              |
| `AttachmentAdded` | Case id, trial, name and value.                                                                                                                                                                                                                             |
| `CaseCompleted`   | Case outcome, optional reason and input hash, and counts.                                                                                                                                                                                                   |
| `CheckCompleted`  | A `CheckResult`, including optional `errorClass` for an error outcome.                                                                                                                                                                                      |
| `RunCompleted`    | The `RunSummary`.                                                                                                                                                                                                                                           |
| `Reporter`        | `onEvent(event, signal?)` and optional `close()`. The run-scoped signal aborts when delivery times out. `close()` runs once per run after its last event, unless the event queue times out. A reporter error is recorded once and never changes an outcome. |
| `SCHEMA_VERSION`  | `1`; bump it only for a breaking event-shape change. Readers must ignore unknown fields.                                                                                                                                                                    |

`time` comes from a monotonic clock (`performance.timeOrigin` plus `performance.now()`), so a changed system clock cannot reorder events. The schema does not require `summary.usage`, so a reader must accept a `RunCompleted` without it, although `RunSummary` always has `usage` in TypeScript.

`TrialResult.errorClass` and `CheckResult.errorClass` are `infrastructure` or `misuse` when core
classifies an error. They are absent for passes and ordinary failures. Core records the class
before serialization removes brands and HTTP status fields. Older histories without it remain
unclassified; compare does not infer it from text. Schema version 1 is unchanged.

A reporter runs beside the trials, on the same thread: an `onEvent` that blocks it (a synchronous call) delays the trials, and their time limits keep running. After the run finishes, a reporter gets `trialTimeoutMs` (120 s when that is shorter) to finish its queued events and `close()`; `runTimeoutMs` bounds case execution, not reporter closing. A timeout appears in `reporterErrors` and changes no outcome: check `reporterErrors` as well as `summary.ok`.

| Export or option                                                   | Default                                    | Contract                                                                                                    |
| ------------------------------------------------------------------ | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `ConsoleReporterOptions` / `consoleReporter({ write?, verbose? })` | `write`: `console.log`; `verbose`: `false` | Prints a run summary and the non-passing cases. `verbose` also prints passing cases and bounded trial logs. |
| `jsonlSink(sink)`                                                  | —                                          | Writes one JSON event plus a newline through a `LineSink`. It keeps no per-run state.                       |
| `LineSink`                                                         | `close`: absent                            | `write(line)` and optional `close()`. A shared sink must tolerate one close per run.                        |

### Model port

| Export                       | Contract                                                                                                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ModelClient`                | `id` is `<provider>:<model>`; `generate(request, signal?)` resolves to a `ModelReply`.                                                                                       |
| `ModelMessage`               | `role` is `system`, `user` or `assistant`; `content` is text.                                                                                                                |
| `ModelRequest`               | Required `messages`; optional `jsonSchema` (`{ name, schema }` for a provider with structured output), `temperature` and `maxOutputTokens` (provider settings). No defaults. |
| `ModelReply`                 | `text`, the provider-reported `model`, optional parsed `json`, and optional `TokenUsage`.                                                                                    |
| `fromFunction(id, generate)` | Makes a `ModelClient` from an application or test function. The id must be non-empty and `generate` must be a function.                                                      |

The decision port is separate from text generation. `DecisionClient` has an `id` and `decide(request, signal?)`. `DecisionRequest` has JSON `state` (`JsonValue`) and named `DecisionQuestion` entries: `yesNo`, `score` with ordered `levels`, or `choice` with `options`. `DecisionReply` has the reply `model`, named `DecisionAnswer` entries and optional `usage`. Answers carry a yes probability or a probability distribution, with optional confidence for score and choice. `fromDecisionFunction(id, decide)` adapts a function. See [Decision models](https://github.com/lzehrung/trialkit/blob/main/spec/decisions.md).

### Streaming

`fromStream(stream, collect)` makes a `Task` from `(input, ctx) => AsyncIterable<chunk>`. Both arguments must be functions. It reads the chunks in order, records `firstChunkMs` after the first chunk, stops reading on `ctx.signal`, tells the source to return without waiting for its answer (a stuck source may never give one), and calls `collect(chunks)` once at the end. A synchronous iterable, an invalid iterator or a `next()` result that is not an object ends the trial in `error`.

`withUsage(task, usage)` wraps a `Task`, calls `usage(output)`, records its `UsageInput`, and returns the unchanged output.

### Agent spans

`Span` records a finished agent operation without an OpenTelemetry dependency or a global tracer.

Append-time ID checks use the accepted ID set rather than scanning earlier spans. Rejected spans reserve no ID or parent, so a corrected append may reuse the ID.

| Export                              | Contract                                                                                                                                                                                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Span`                              | A non-empty `name`, a unique 1–64-character `spanId`, JSON `attributes` and `status: 'ok' \| 'error'`; optional `parentSpanId`, `start` and `end`. A parent is recorded first; times are non-negative, trial-relative milliseconds. |
| `SpanAttributes`                    | A readonly JSON key and value mapping, including GenAI semantic-convention keys.                                                                                                                                                    |
| `toolCallsOf(spans)` / `ToolCall`   | Projects `execute_tool` spans in record order: name, arguments, result, span id, index and an optional error flag. An absent attribute and a JSON `null` both read `null`; `hasArguments` and `hasResult` tell them apart.          |
| `modelCallsOf(spans)` / `ModelCall` | Projects `chat` and `generate_content` spans in record order: name, model, span id and index.                                                                                                                                       |

`ctx.span` snapshots valid input. A trial accepts at most 1,000 spans and 1,048,576 UTF-8 bytes ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/agent-spans.md)). Captured tool arguments, results and messages can be sensitive.

`spansOfAiSdk(result)` of `@trialkit/core/ai-sdk` converts the steps of a completed AI SDK v6 or v7 `generateText` result, or of a consumed `streamText` result, to spans. It returns a promise; record each span with `ctx.span`. It needs no AI SDK package. It removes cumulative earlier messages from recognized v6 results; v7 and other step-local results retain repeated messages. It captures assistant messages, tool arguments and results; call it only when you want to record that content.

`@trialkit/core/ai-sdk` converts AI SDK results to spans; `@trialkit/judge/ai-sdk` is a model client. `@trialkit/core/otel` imports spans, while `@trialkit/report-otel` exports events. These subpaths use web APIs and need no Node file APIs.

#### OpenTelemetry import

`spansOf(readableSpans, options?)` of `@trialkit/core/otel` converts finished OpenTelemetry SDK 2.x spans that you collected. It reads no global provider and needs no OpenTelemetry package.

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

`casesFromRows(rows, options)` validates case rows that your app already has (a database, an API) with the rules of [`readCases`](#cases-from-a-file), and returns new cases in row order. A known readonly row array infers its input and expected types, excluding null optional expectations. The fallback `casesFromRows<I = unknown, E = unknown>(rows: unknown, options): EvalCase<I, E>[]` keeps unknown sources unknown; optional type parameters state the caller's trust without validating those types. It reads no file and does not change `rows`. It copies tags and metadata; input and expected values are shared with the row. An optional field that is `null` counts as not given.

`CaseRowsOptions` has these fields:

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

This subpath also holds `runFileOpener`, `withDefaultReporters` and `createEvalMatchers` for adapter authors.

`runFilePath(options, reporter, extension)` validates the same file options and returns a function from `{ evalName, runId }` to the final path, without creating a directory or file. File reporters use it when they must publish a completed draft rather than stream to an open file.

| Export                                        | Contract                                                                                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `RunFileOptions`                              | Exactly one non-empty `{ dir }` or `{ path }`. A directory gets one exclusive file per run; a path must not exist.        |
| `jsonlFile(options)`                          | A `Reporter` that writes one JSON Lines file per run.                                                                     |
| `runFileOpener(options, reporter, extension)` | Validates file options once and returns an exclusive `FileHandle` opener for a custom file reporter.                      |
| `withDefaultReporters(options)`               | Adds `jsonlFile({ dir: 'eval-results' })` when `reporters` is absent, `undefined` or `null`; `reporters: []` stays empty. |

A directory gets `<slug>.<run id>.<extension>`. The slug is the eval name with each run of characters other than Unicode letters, digits, `_`, `.` and `-` replaced by `-`, cut at a UTF-8 character boundary to at most 200 bytes. The run id already makes the name unique.

#### Cases from a file

`readCases(path)` synchronously reads one UTF-8 `.jsonl` or `.csv` file into ordered `EvalCase<unknown, unknown>[]`; it has no options. Optional type parameters state the caller's input and expected types, without validating them. JSON Lines needs `id` and `input` and accepts `expected`, `tags`, `metadata`, `skip` and `xfail`. CSV needs the columns `id` and `input`; `expected` and semicolon-separated `tags` are optional, an empty cell is absent, and other columns become string metadata. An invalid, empty or duplicate row throws a `TypeError` with the path, the physical line and the reason; an unreadable file throws an `Error` that names the path, with the system error as its cause ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-a-file)).

#### Reading JSON Lines files

`readRuns(paths, options?)` returns an `AsyncIterable<FileRuns>`. It takes non-empty file paths, scans `.jsonl` files below named directories at any depth, reads each physical file once, and reports bad lines in `problems` instead of stopping. A named path that does not exist throws when the iteration starts. The [run-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md) has the line, schema and duplicate-run rules.

`FileRuns` has `file`, fresh `runs` and `problems`. A `ReadRun` has `runId`, `events` (every `TrialkitEvent` except `AttachmentAdded`, typed `ReadEvent`, beginning with `RunStarted`), the selected `attachments` and `complete`. A `ReadProblem` has `reason` and an optional one-based `line`.
`FileRuns.status` defaults to absent: `unreadable` means reading failed, `empty` means no nonblank line, and `unusable` means nonempty rejected content with no usable run. Duplicate-only files stay usable.

| `ReadRunsOptions` field | Default | Meaning                                                                                                                                         |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`                 | None    | `(event) => reason \| undefined`; a rejected event becomes a line problem.                                                                      |
| `attachments`           | None    | Attachment names to keep; other attachments are omitted.                                                                                        |
| `runIds`                | All     | Non-empty run ids to include; an empty list selects none. A run id that it leaves out is omitted silently, before the event fields are checked. |

### Utilities

The runtime-neutral `@trialkit/core/util` subpath exports these helpers. The root entry does not.

| Export                             | Contract                                                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `canonicalJson(value)`             | Canonical JSON (UTF-16-sorted keys, ECMAScript numbers); throws for a value that is not JSON.                                |
| `sha256Hex(text)`                  | Resolves to the SHA-256 of UTF-8 text, as 64 lowercase hexadecimal characters. Rejects a lone surrogate with `TypeError`.    |
| `trimText(text)`                   | Trims ECMAScript whitespace: U+FEFF yes, U+0085 and U+001C–U+001F no.                                                        |
| `describeValue(value)`             | Total, JSON-like text for messages, clipped to 200 characters.                                                               |
| `errorMessage(value)`              | A thrown value's string `message`, else `describeValue(value)`; works across realms.                                         |
| `misuseError(message, { cause? })` | A `TypeError` that core records as an `error`, for an invalid dataset or option that a scorer finds.                         |
| `isPlainObject(value)`             | True for object literals, null-prototype objects and their cross-realm equivalents; false for arrays, classes and built-ins. |
| `scoreInterval(rate, n)`           | The 95% score interval for a rate and effective sample size; used for case-clustered pairwise estimates.                     |

`scoreInterval` returns finite, ordered bounds within `[0, 1]` for every positive finite effective sample size, including subnormal values.

`@trialkit/core/internal` holds helpers that trialkit packages share. It has no compatibility promise and is only for packages using the same release of core.

`@trialkit/core/internal/node` is the same-release Node-only entry. `discoverJsonlFiles(paths, onEmptyDirectory?)` shares history and trace discovery. When supplied, the callback sees each empty directory before real paths are deduplicated; by default there is no callback.

### Unit tests of a scorer

`trialContext(options?)` from the runtime-neutral `@trialkit/core/testing` subpath makes a trial context for a direct call of a scorer or a task, outside a run. Each call checks its arguments as in a trial, and `skip` throws.

```ts
import { trialContext } from '@trialkit/core/testing';
import { exact } from '@trialkit/scorers';

const ctx = trialContext({ caseId: 'refund' });
const score = await exact().score({
  evalCase: { id: 'refund', input: 'q', expected: 'yes' },
  output: 'yes',
  ctx,
});
console.log(score.pass, ctx.attachments, ctx.usage, ctx.metrics);
```

| Option   | Default                    | Contract                      |
| -------- | -------------------------- | ----------------------------- |
| `caseId` | `'case'`                   | A non-empty string.           |
| `trial`  | `1`                        | A positive integer.           |
| `signal` | a signal that never aborts | The `ctx.signal` of the call. |

The context keeps `attachments` (each `attach` and `log`, in call order), `usage` (the sum of `addUsage`, absent before a call) and `metrics` (the last value of each name). A key that is not an option throws a `TypeError`.

## Runner adapters

Vitest and Jest scoring matcher refusals stay misuse errors even when caught; a refused `.not.toPass()` calls no scorer and records no score.

**For adapter authors.** `@trialkit/core/adapter` is runner-neutral. Declare one runner test for every `SuiteTest` in order, call `select()` before a test starts when the runner knows its selection, await each `run()`, map its `TestReport`, and call `close()` from an unbounded after-tests hook. `close()` aborts a trial that still runs (a test that the runner abandoned). Disable the runner's retries, timeouts and test reordering: trialkit owns repeats, per-trial timeouts and the final set-check test.

`startRun(definition, options?)` is the supported low-level entry for an adapter that manages cases itself. Its `Run<I, E>` exposes `id`, `runCase` and an idempotent `finish`.

### Suites

| Export                                                              | Contract                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createSuite(definition, options = {}, caller = createSuite)`       | Creates a definition-form `Suite`, validates at declaration, and starts the run at the first test.                                                                                                                                                                                   |
| `createTestSuite(name, options, declare, caller = createTestSuite)` | Creates a test-form `Suite`; `declare` receives `EvalIt`.                                                                                                                                                                                                                            |
| `Suite`                                                             | `name`, ordered `tests`, `select(names)` and `close()`. `close()` rejects for a reporter error, an incomplete run, cases ran but none reached a verdict, a failed check whose test did not run, a partial check that running skips caused, or a `tokenBudget` that counted no token. |
| `SuiteTest`                                                         | A case id or `set checks`, an optional `mode: 'only' \| 'skip'`, and a one-shot `run(signal?, hooks?)`.                                                                                                                                                                              |
| `TestReport`                                                        | `{ status: 'pass'; warning? }`, `{ status: 'skip'; message }` or `{ status: 'fail'; error }`; a case report also has its outcome, trial-count text and, for a failed case, bounded logs.                                                                                             |
| `createTrialHooks(options)`                                         | Builds the shared assertion-count and snapshot checks. Pass `expect` with the runner's `getState()` and `setState()` methods, plus optional `withinTrial` and `refused()`.                                                                                                           |

`caller` is the adapter function that the app called (`evalSuite`, `describeEval`): a failure that has no frame in the app's code gets that call's frames, so the runner points at it.

A runner reports `pass` as a pass; `fail` and `error` as a failure (an infrastructure error stays an infrastructure error, and a misuse keeps its error class); `skip` and `xfail` as a skip with the reason; and `xpass` as a pass with a warning. The `set checks` test fails for a failed or errored check, skips when every check skips, and otherwise passes (with a warning for partial skips).

A check that skips because all its covered cases are `xfail` or `xpass` is not partial. An unrelated runtime skip outside its `where` does not fail `close()` or make `RunSummary.ok` false.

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
| `labels`             | `{}`      | String-valued run labels. Both suite forms copy them at declaration, for identity and for `RunStarted`.                                  |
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
