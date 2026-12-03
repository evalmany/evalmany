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
Distinct containers returned by property reads keep their own values in score data and in the automatic `run` attachment.
Each scorer gets its own argument record. Assigning to `output` does not change another scorer's argument. Nested application values remain shared.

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

`addUsage` reads each field once, including prototype getters. An unreadable field is misuse and keeps the original cause. Only details known throughout a trial enter the run aggregate, separately for the total and each source.

Cumulative usage and attribution sums must stay finite. An overflowing contribution is refused atomically, leaving earlier totals and the token budget unchanged. A trial-to-run overflow ends the case in `error`, even after a verdict or `ctx.skip()`, and stops other work. The misuse trial retains attachments and logs, metrics, trace id and finished spans. Its duration is clamped to zero if the clock moves backwards.

A log entry (a `trialkit.log.v1` attachment) has a one-based sequence and a trial-relative offset rounded to the nearest microsecond. An entry is at most 8 KiB; a trial accepts at most 1,000 entries and 256 KiB in total; an invalid or excess entry is misuse ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/trial-logs.md)). Log data can hold secrets: redact it first.

#### `TrialPolicy`

Policy counts must fit finite doubles so `RunStarted.policy` is valid JSON. Python also refuses integers beyond that range before reporters or tasks start.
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
`filter` is synchronous. Async functions fail at creation; a returned promise or thenable is refused before truthiness conversion and its rejection is observed. A throwing filter emits no events for its case and records `stoppedBy: 'error'` unless an earlier cause won. When `runEval` observes the rejection, it stops new dispatch, aborts active trials, finishes the run and rethrows. A concurrent case can start before that. With `startRun`, a filter rejection does not block later `runCase` calls.
Pass `controller.signal`, not an `AbortController`, as `signal`. Pass reporters in an array, such as `[reporter]`.
Python uses snake_case options (`early_stop`, `trial_timeout_ms`) and `ScoreValue(value, passed)`, not a score dictionary. Its unknown-keyword errors suggest close spellings.

Registration snapshots and validates the ordered case rows, IDs and declared marks before hashing. For `evalSuite`, registration happens at declaration. Later edits to the caller's rows or list cannot change dispatch, results or check coverage; `filter` and `where` still run at dispatch and check time.
Core also keeps the validated task and ordered lists of scorers and set checks. Editing the definition or those lists later does not change the registered run.
Python definitions require a built-in `str` for the dataset ID, not a subclass.
Tags and metadata are copied before validation; the copy supplies the registered case. Metadata values must be strings, finite numbers or booleans. Validation rejects an own enumerable `toJSON` method and omits a non-enumerable one. It calls neither.
On direct core calls, once core checks the option keys, it reads each supported property once before validating any value. The shared order is `reporters`, `trialTimeoutMs`, `runTimeoutMs`, `maxErrors`, `labels`, `config`, `filter`, `signal` (not in suites), `partialChecks`, `tokenBudget`. Then core reads `concurrency` for `runEval`, `name` and `concurrency` for `createSuite`, or `task`, `trials`, `verdict`, `earlyStop`, `errorRetries`, `checks`, `name` for `createTestSuite`. Getters that change another option or its contents are unsupported.

`RunSummary.stoppedBy` is `tokenBudget`, `runTimeout`, `maxErrors`, `signal` or `error`, set only when that cause kept work from starting or cut unsettled work before finish began. A caller abort that cuts a running trial before finish makes the run non-OK, even after a decided verdict or with no retries left. Work that settled before the abort keeps its result and adds no stop flag.
Passing the same caller signal to `runCase` does not make a run-wide abort case-only.
A trial that returns in response to its own deadline still records a timeout, with no scores.

Suite `close()` stops new dispatch immediately. If a serial case's filter closes the suite, that case fails its runner test without starting a task or recording a result. Closing aborts active cases and prevents fresh tests from opening a run. If a test already started initialization, `close()` waits for that run and its reporters. `Run.finish()` alone disarms the run deadline, but does not cancel active trials or disarm their own deadlines.
Closing is the designed end of the suite, not caller cancellation: it adds no `stoppedBy: 'signal'`, including with concurrency above one. TypeScript look-ahead cases settle in `error` before `RunCompleted`; `close()` reports a failure that a look-ahead case's test did not report.
Starting `Run.finish()` stops new trial evidence, usage and stop causes from entering the run before set checks start. A caller can still abort an active trial. The active case returns its own results and any earlier cutoff to its caller.
Concurrent or reentrant calls of the same suite test join one in-flight execution and get the same report. Later calls replay it.
`evalSuite` captures its trial policy at declaration. Lazy start uses that policy to validate set checks, run trials and report case results. A custom verdict's `atLeast` is read once and validated before use.

The captured clock decides when a run or trial is overdue, at actual callback entry (including a body delayed by an adapter hook) and at settlement, even if a timer is early or delayed. Equality is on time. An abort takes effect when core sees it, not at its source timestamp. A later abort or deadline check cannot replace the cutoff that core has already observed ([abort ordering](https://github.com/lzehrung/trialkit/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters)).
TypeScript measures deadlines with `performance.now()`, so a frozen clock (for example, from partial fake timers) delays timeouts until the clock advances.

#### The config of a run

`config` records the settings under test; core does not apply them. A member that JSON drops (`undefined`, a function, a symbol) is refused. The materialized root must be a plain object, and nested hooks such as `Date` keep their JSON values. Core serializes config once, at launch for `runEval` and `startRun` and at declaration for both forms of suite. That snapshot determines `RunStarted.config` and `configHash` (`sha256:` plus the hash of its canonical JSON). The CLI groups and compares by that hash. Keep secrets out of config.

### Outcomes

`TrialOutcome` is `pass | fail | error`; `CaseOutcome` adds `skip | xfail | xpass`; `CheckOutcome` is `pass | fail | error | skip`.

| Subject | Outcome rule                                                                                                                                                                                                                                                           |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trial   | `pass` when every score passes; `fail` for a failed score or ordinary uncaught exception; `error` for infrastructure, timeout, abort or trialkit misuse.                                                                                                               |
| Case    | `pass` or `fail` when counted trials decide the policy; `error` when no verdict can be reached, including an interrupted, undecided case; `skip` for a mark, filter, budget, `ctx.skip` or a case that never started; `xfail` and `xpass` transform a decided verdict. |

Use the [classification rules](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md) for task, scorer, set-check and test-body errors. A case that skips later keeps its trial counts. `RunSummary.ok` is false for a failure, an error, an early stop, a run with no case verdict, or a partial check that a case caused by skipping while it ran. [Set checks](#set-checks) lists the outcome rules of a check.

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
- A normal `skip` keeps earlier trial counts and accepted usage. Its own trial is not counted, emits no `TrialCompleted` and starts no later trial. See [usage](#trialcontext) for an overflow during a skip.

### Set checks

`rate({ name, where?, over? })` builds a `SetCheck` with `atLeast(threshold)` for an absolute requirement or `notWorseThan({ passes, n })` for a baseline. The name must be non-empty; when supplied, `where` must be a function, not `null`. `tag(name)` returns a `CasePredicate` for tagged cases.

| `RateOptions` field  | Default               | Meaning                                                                               |
| -------------------- | --------------------- | ------------------------------------------------------------------------------------- |
| `name`               | Required              | Unique check name.                                                                    |
| `where`              | All non-skipped cases | Cases covered by the check.                                                           |
| `over`               | `'cases'`             | `'cases'` counts passing decided cases; `'trials'` counts passing counted trials.     |
| `atLeast(threshold)` | Required              | A number from 0 through 1. The check data has the counts and the 95% Wilson interval. |

`notWorseThan` needs baseline counts with integers `0 <= passes <= n` and `n >= 1`. It fails only when the whole 95% Newcombe interval of the change is below zero; its data includes both counts and the interval. These intervals assume independent observations. Use the same slice and measurement for both runs. `over: 'trials'` is refused when `earlyStop` is true and `trials` exceeds 1: stopping changes the weights of cases. Use `earlyStop: false` for fixed trials.
The fixed-trial rule applies across ESM and CommonJS. A trial-rate check refuses an eligible `pass`/`fail` observation total beyond the finite-double range as misuse; use fewer cases or trials.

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
`where` and `evaluate` are synchronous. Async functions fail early; returned thenables are observed and refused as misuse. An error from either callback does not abandon reporter finalization.

Missing trial observations keep the run non-OK even if a separate case also did not run. The checks test reports a failure once. If the test is skipped or interrupted before it reports failure, suite close reports it instead; for a check that skipped for an incomplete sample, close names it with the observed/requested trial counts.

Overlapping checks count each covered runtime skip once. Close reports them in dataset order and does not count a skip outside the partial checks' slices.

### Errors

| Export                                     | Contract                                                                                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infrastructureError(message, { cause? })` | Returns an `Error` named `InfrastructureError`, for an outage that your code identifies, such as a client that reports an HTTP failure as a plain error. |
| `isInfrastructureError(value)`             | Detects that brand and the known infrastructure shapes, safely and across realms and package copies.                                                     |

The classifier recognizes timeouts, aborts, connection errors, exhausted SDK retries, network codes, `TypeError: fetch failed`, and an integer HTTP `status` or `statusCode` of 400–599 on an error or its `response`. It follows `cause`, `lastError` and `errors` breadth-first, for at most three links and 64 values. [The contract](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md#error-classification) has the exact list and the cancellation rules for Python scorers.

`TrialResult.errorClass` and `CheckResult.errorClass` are `infrastructure` or `misuse` when core
classifies an error. They are absent for passes and ordinary failures. Core records the class
before serialization removes brands and HTTP status fields. Older histories without it remain
unclassified; compare does not infer it from text. Schema version 1 is unchanged.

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

Completed case identities, verdicts and trial evidence are read-only before a check or caller sees them. Score and attachment validation keeps the checked snapshot. `score()` returns a sealed `Score`; the scorer's `ScoreValue` stays mutable.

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
| `RunCompleted`    | The `RunSummary` and optional `openCaseIds` for cases that had started but not completed when `finish()` closed the run.                                                                                                                                    |
| `Reporter`        | `onEvent(event, signal?)` and optional `close()`. The run-scoped signal aborts when delivery times out. `close()` runs once per run after its last event, unless the event queue times out. A reporter error is recorded once and never changes an outcome. |
| `SCHEMA_VERSION`  | `1`; bump it only for a breaking event-shape change. Readers must ignore unknown fields.                                                                                                                                                                    |

`time` comes from a monotonic clock (`performance.timeOrigin` plus `performance.now()`), so a changed system clock cannot reorder events. The schema does not require `summary.usage`, so a reader must accept a `RunCompleted` without it, although `RunSummary` always has `usage` in TypeScript.

Open cases do not enter the terminal case counts. Their earlier trial events stay in the history, but `finish()` does not wait for them or admit late work events.

Each reporter receives its own event evidence, detached from the results and from other deliveries.

A synchronous `onEvent` can block trials while their time limits keep running. At the end of the run, each reporter gets its own [drain deadline](https://github.com/lzehrung/trialkit/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters), separate from `runTimeoutMs`. Check `reporterErrors` as well as `summary.ok`.
An optional reporter `close` must be a function when present and not null; core refuses it before work starts.
In Python, a reporter that cancels its own callback is a reporter error, not caller cancellation; the event queue stops but the reporter can still close.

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
`passAtK` sums the success chances directly when success is rare, avoiding a rounded zero from subtracting the failure chance from 1.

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

`jsonlFile` works in Node.js, Bun and Deno without a global Node `Buffer`. A drain timeout can leave an incomplete file. See the [run-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md) for write and cleanup rules.

#### Cases from a file

`readCases(path)` synchronously reads one UTF-8 `.jsonl` or `.csv` file into ordered `EvalCase<unknown, unknown>[]`; it has no options. Optional type parameters state the caller's input and expected types, without validating them. JSON Lines needs `id` and `input` and accepts `expected`, `tags`, `metadata`, `skip` and `xfail`. CSV needs the columns `id` and `input`; `expected` and semicolon-separated `tags` are optional, an empty cell is absent, and other columns become string metadata. An invalid, empty or duplicate row throws a `TypeError` with the path, the physical line and the reason; an unreadable file throws an `Error` that names the path, with the system error as its cause ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-a-file)).

#### Reading JSON Lines files

`readRuns(paths, options?)` returns an `AsyncIterable<FileRuns>`. It takes non-empty file paths or directories and reports bad lines in `problems`. A named path that does not exist throws when the iteration starts. The [run-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md) defines discovery, resolved paths and duplicate runs.

`FileRuns` has `file`, fresh `runs` and `problems`. A `ReadRun` has `runId`, raw `events` beginning with the `RunStarted` tag, selected `attachments` and `complete`. A `ReadProblem` has `reason` and an optional one-based `line`.

`ReadEvent` guarantees only a string `type`, a non-empty `runId` and `schemaVersion: 1`. The reader checks required-field presence for known event types, not payload types; future types are kept. Selected attachments also have the `AttachmentAdded` tag and a matched string `name`. `complete` means the run has a `RunCompleted` tag, not a valid summary.
`FileRuns.status` defaults to absent: `unreadable` means reading failed, `empty` means no nonblank line, and `unusable` means nonempty rejected content with no usable run. Duplicate-only files stay usable.

| `ReadRunsOptions` field | Default | Meaning                                                                                                                                         |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`                 | None    | `(event) => reason \| undefined`; a rejected event becomes a line problem.                                                                      |
| `attachments`           | None    | Attachment names to keep; other attachments are omitted.                                                                                        |
| `runIds`                | All     | Non-empty run ids to include; an empty list selects none. A run id that it leaves out is omitted silently, before the event fields are checked. |

The synchronous `check` can reject a non-attachment event. Async functions fail early; returned thenables are observed and refused as misuse. The event tag selects the fields to check; it does not certify their types. Validate only the fields your consumer uses:

```ts
import type { ReadRun } from '@trialkit/core/node';
import { isPlainObject } from '@trialkit/core/util';

function recordedStart(run: ReadRun) {
  const { evalName, dataset, labels } = run.events[0];
  if (!isPlainObject(dataset) || !isPlainObject(labels)) return undefined;
  const { size } = dataset;
  const { model } = labels;
  if (typeof evalName !== 'string' || typeof size !== 'number' || typeof model !== 'string') {
    return undefined;
  }
  return { evalName, size, model };
}

function recordedEvidence(run: ReadRun) {
  const summary = run.events.find((event) => event.type === 'RunCompleted')?.['summary'];
  const ok =
    typeof summary === 'object' &&
    summary !== null &&
    'ok' in summary &&
    typeof summary.ok === 'boolean'
      ? summary.ok
      : undefined;
  const trial = run.attachments[0]?.['trial'];
  return {
    ok,
    trial: typeof trial === 'number' && Number.isSafeInteger(trial) ? trial : undefined,
  };
}
```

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

Within a test-form trial, recorded scores follow the order of the `score` calls, not the order in which concurrent scorers finish. A caught scorer skip leaves no score. The implicit `assert` score comes last.

Both forms declare one runner test per case, then one `set checks` test if the eval has checks. Declare suites at the top level of a test file in case order. `declare` runs immediately. Stock adapters record JSON Lines in `eval-results/` when `reporters` is omitted; pass `reporters: []` to turn that off.

Adapters can expose shared trial policy through `bindSuiteDefaults(defaults, declareSuite, prepareOptions)`. It validates the policy when called and returns bound `describeEval` and `evalSuite` functions. `declareSuite` registers a `Suite` with the runner. `prepareOptions` adds the adapter's default reporter, if any. A call or definition overrides the shared fields it sets; all other run options remain per suite.

**For adapter authors.** Make one `createSuiteScopes()` lookup for the collecting context. Pass the collecting file (or `undefined` for a fileless runner) to that lookup and give its scope to `suite.testsFor(scope)`. See the [registration contract](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#adapter-reports) for duplicate identities.

Call `select()` before a test starts when the runner knows its selection, await each `run()`, map its `TestReport`, and call `close()` from an unbounded after-tests hook. `close()` aborts a trial that still runs (a test that the runner abandoned). Disable the runner's retries, timeouts and test reordering: trialkit owns repeats, per-trial timeouts and the final set-check test.

`startRun(definition, options?)` is the supported low-level entry for an adapter that manages cases itself. Its `Run<I, E>` exposes `id`, `runCase` and an idempotent `finish`.
`runCase` uses only the supplied case id to look up the registered row; it ignores replacement input, expected answers and marks. It accepts an optional case-only signal. Duplicate or unknown ids and calls after `finish()` fail without marking the run.

### Suites

| Export                                                              | Contract                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createSuite(definition, options = {}, caller = createSuite)`       | Creates a definition-form `Suite`, validates at declaration, and starts the run at the first test.                                                                                                                                                                                     |
| `createTestSuite(name, options, declare, caller = createTestSuite)` | Creates a test-form `Suite`; `declare` receives `EvalIt`.                                                                                                                                                                                                                              |
| `createSuiteScopes()` and `SuiteScope`                              | Makes a lookup from the runner's file to a registration scope. If the runner has no file, pass `undefined` to the lookup to get its shared fileless scope.                                                                                                                             |
| `Suite`                                                             | `name`, `testsFor(scope)`, `select(names)` and `close()`. `close()` rejects for a reporter error, an incomplete run, cases ran but none reached a verdict, a failed check whose test did not run, a partial check that running skips caused, or a `tokenBudget` that counted no token. |
| `SuiteTest`                                                         | A case id or `set checks`, an optional `mode: 'only' \| 'skip'`, and a one-shot `run(signal?, hooks?)`.                                                                                                                                                                                |
| `TestReport`                                                        | `{ status: 'pass'; warning? }`, `{ status: 'skip'; message }` or `{ status: 'fail'; error }`; a case report also has its outcome, trial-count text and, for a failed case, bounded logs.                                                                                               |
| `createTrialHooks(options)`                                         | Builds the shared assertion-count and snapshot checks. Pass `expect` with the runner's `getState()` and `setState()` methods, plus optional `withinTrial` and `refused()`.                                                                                                             |

A runner hook that throws ends the case in `error` without retrying; a body error that passes through a hook keeps its ordinary classification.

`it.for` uses the full expanded name as the case id. See the [expansion rules](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md).

`caller` is the adapter function that the app called (`evalSuite`, `describeEval`): a failure that has no frame in the app's code gets that call's frames, so the runner points at it.

The optional final argument of `createSuite` and `createTestSuite` supplies shared policy defaults. When omitted, the built-in defaults apply. Both helpers validate the policy after applying defaults.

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

Requested cases and look-ahead cases share the concurrency limit. At the default of one, requested cases run one at a time without look-ahead. A cutoff records a waiting case as skipped without calling its filter or task. The skip counts in set-check coverage. Close alone does not record a skip or change `stoppedBy`.
Close checks queued deadlines at its entry time, not as each request leaves the queue.

`EvalOptions<I, O>` powers `createTestSuite`: `SuiteOptions` without `concurrency`, plus a required `task`, optional `checks` (default none) and the `TrialPolicy` fields with their defaults. `CaseMarks` has optional `tags`, `metadata`, `skip` and `xfail`, all absent by default. `EvalTestBody<I, O>` receives an `EvalTestContext<I, O>`: a `TrialContext` plus `run(input)` and `score(scorer, output, expected?)`. `score` takes the output type of its scorer, so a body can score evidence that it builds from the result of `run`. Await both promises. In TypeScript, `run(input)` starts the task at the call; in Python it starts when awaited.

| Export           | Contract                                                                                                       |
| ---------------- | -------------------------------------------------------------------------------------------------------------- |
| `EvalIt<I, O>`   | Declares `it(name, body)`, marks, `for(rows)`, `only` and `skip`; names become case ids.                       |
| `MatcherContext` | The matcher bridge for adapters: `score` follows the same pipeline; `reject` creates a misuse error.           |
| `TrialHooks`     | Optional `withinTrial(matcher, body)` and `afterTrial()`; with no hooks, core calls the body directly.         |
| `RefusedFeature` | `'expect.soft' \| 'expect.assertions' \| 'snapshot'`; return one from `afterTrial` to end the case in `error`. |

`createEvalMatchers()` of `@trialkit/core/node` creates an opt-in `toPass` matcher and its `withinTrial` hook. Call it once per adapter copy, so that concurrent and timed-out trials keep separate matcher contexts.

The Python twin is `trialkit.core.adapter`; [pytest-trialkit](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) documents its runner integration.
