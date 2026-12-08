# @trialkit/core

A dependency-free engine for LLM evals: it repeats each case, decides a verdict, keeps outages separate from quality failures, and emits JSON Lines events.

Writing tests in Vitest, Jest, or `node:test`? Start with the runner adapter ([Vitest](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md), [Jest](https://github.com/lzehrung/trialkit/blob/main/packages/jest/README.md), or [`node:test`](https://github.com/lzehrung/trialkit/blob/main/packages/node-test/README.md)) instead of calling `runEval` directly.

## Install

```sh
npm install --save-dev @trialkit/core
```

- Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. No dependencies.
- Smoke-tested on Bun 1.4.4 and Deno 2.9.8 for all runtime-neutral subpaths (`/util`, `/adapter`, `/otel`, `/ai-sdk`, `/testing`) and `/node`.
- File APIs live only in [`@trialkit/core/node`](#node-files).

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

- `TrialPolicy` defaults to one trial and an `all` verdict. Change it for variable model output.
- An outage, timeout, or infrastructure error is an `error`. A wrong answer is a `fail`.
- Add a `Reporter` to save the event stream. [`jsonlFile`](#node-files) writes one JSON Lines file per run.

## Subpaths

| Subpath                  | Purpose                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `@trialkit/core`         | Definitions, `runEval`, `forConfigs`, `TrialContext`, `rate`, `ModelClient`, `DecisionClient`, `fromStream`, and `casesFromRows`. |
| `@trialkit/core/node`    | File reporters (`jsonlFile`, `junitFile`), `readCases`, `readRuns`, and `createEvalMatchers`.                                     |
| `@trialkit/core/util`    | `canonicalJson`, `sha256Hex`, `trimText`, `describeValue`, `errorMessage`, `misuseError`, `isPlainObject`, and `scoreInterval`.   |
| `@trialkit/core/testing` | `trialContext` and `TestTrialContext` for scorer and task unit tests.                                                             |
| `@trialkit/core/adapter` | `startRun`, `createSuite`, `createTestSuite`, and suite helpers for runner adapters.                                              |
| `@trialkit/core/otel`    | `spansOf` to convert collected OpenTelemetry SDK 2.x spans.                                                                       |
| `@trialkit/core/ai-sdk`  | `spansOfAiSdk` to convert AI SDK v6 or v7 results into spans.                                                                     |

## API reference

### Definitions

- `defineEval(definition)` returns its argument unchanged so TypeScript infers `I`, `O`, and `E`. It does not validate.
- `runEval` and the adapter factories validate before a run starts.

| Export                    | Contract                                                                                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EvalDefinition<I, O, E>` | `name`, `dataset`, `task`, and at least one uniquely named `Scorer`; optional `checks` and `TrialPolicy` fields. Each scorer must accept every task output (a `string` scorer for a nullable task is a type error). |
| `Dataset<I, E>`           | A non-empty readonly `cases` list. `id` defaults to the eval name and is excluded from the dataset hash.                                                                                                            |
| `EvalCase<I, E>`          | A unique, non-empty `id`, an `input`, and optional fields below. Unknown fields are rejected.                                                                                                                       |
| `Task<I, O>`              | `(input, ctx) => O \| Promise<O>`. Call the same path that production uses.                                                                                                                                         |
| `Scorer<I, O, E>`         | Non-empty `name` and `version`, plus `score(args)`. Change `version` when logic changes. Core reads all three once, when the run starts.                                                                            |
| `ScoreArgs<I, O, E>`      | `evalCase`, `output`, `ctx`, and `spans`. Core always passes `spans`; direct scorer calls may omit it.                                                                                                              |
| `ScoreValue` / `Score`    | `value`, `pass`, optional `reason`, and optional JSON `data`. Recorded `Score` adds `name` and `version`. Scorer values are `0`–`1`; set-check values are any finite number.                                        |
| `SetCheck`                | Unique `name`, optional `where` (`CasePredicate`: `(evalCase) => boolean`; falsy excludes the case; default: all non-skipped cases), and `evaluate(results)`. See [Set checks](#set-checks).                        |

- Core snapshots accepted scorer and set-check `data` and keeps object property order. Later mutations cannot rewrite it.
- An unreadable result (a throwing getter or serialization hook) is misuse, not a counted failure.
- A scorer's own `TypeError` remains a quality failure.
- Distinct containers returned by property reads keep their own values in score data and the `run` attachment.
- Each scorer gets its own argument record, but receives the task output by reference and must treat it as read-only.

| `EvalCase` field | Default | Meaning                                                                                    |
| ---------------- | ------- | ------------------------------------------------------------------------------------------ |
| `expected`       | None    | Value that scorers receive.                                                                |
| `tags`           | None    | String tags; `tag()` selects them.                                                         |
| `metadata`       | None    | String, finite-number, or boolean labels (`Metadata`).                                     |
| `skip`           | None    | Non-empty reason; the case does not run.                                                   |
| `xfail`          | None    | Non-empty reason; a failed verdict becomes `xfail`, and a passing verdict becomes `xpass`. |

- Each definition-form trial gets a fresh copy of the case `input`.
- Core copies plain objects and arrays whose prototype is `Array.prototype`. It keeps property descriptors and leaves accessors uncalled.
- Other values (array subclasses, class instances, `Date`, `URL`, `Buffer`) stay shared and untraversed. Mutating them alters the dataset for later trials.

#### `TrialContext`

| Member                | Contract                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| `caseId`, `trial`     | Case id and one-based trial number.                                                                 |
| `signal`              | Aborts on run cancellation, trial timeout, or trial end. Pass it to work that can wait.             |
| `traceId`             | Optional string recorded with the trial. A non-string value throws.                                 |
| `attach(name, value)` | Snapshots JSON data into an `AttachmentAdded` event; `undefined` becomes `null`. `run` is reserved. |
| `log(message, data?)` | Emits a bounded trial log with optional JSON `data` (`null` and `undefined` omit it).               |
| `span(span)`, `spans` | Adds a validated finished span; reads immutable recorded spans ([Agent spans](#agent-spans)).       |
| `addUsage(usage)`     | Adds finite, non-negative token usage and USD cost; counts are rounded.                             |
| `metric(name, value)` | Records a finite number under a string name; the last value for a name wins.                        |
| `skip(reason)`        | Ends the open case as `skip`; usage already added still counts.                                     |

- Calls and assignments after a trial ends do nothing, except `skip` still throws.
- `TokenUsage` accepts optional `inputTokens`, `outputTokens`, `cachedInputTokens`, `reasoningTokens`, and `cost`.
- `UsageInput` also accepts AI SDK fields `inputTokenDetails.cacheReadTokens` and `outputTokenDetails.reasoningTokens`. Detail fields must be objects.
- `UsageBy` has optional `task` and `scorers` totals. A `null` field counts as absent.
- `addUsage` treats a non-object or a non-empty object without usage fields as misuse. An empty object records nothing.
- Only reported contributions affect totals. A trial without usage keeps known details; an explicit zero-token call without details makes them unknown.
- `addUsage` reads each field once, including prototype getters. An unreadable field is misuse and preserves the original cause.
- Only details known throughout a trial enter the run aggregate, tracked separately for totals and each source.
- `withUsage` requires a synchronous picker returning a plain `UsageInput`. Async functions and returned thenables are misuse; await async work in the task.
- Cumulative usage and attribution sums must stay finite. Overflowing additions fail atomically and leave earlier totals and the token budget unchanged.
- A trial-to-run overflow ends the case in `error`, even after a verdict or `ctx.skip()`, and stops other work.
- A misuse trial keeps its attachments, logs, metrics, trace id, and finished spans. Its duration clamps to zero if the clock moves backwards.
- A `ctx.log` entry (`trialkit.log.v1` attachment) has a one-based sequence and trial-relative offset rounded to the nearest microsecond.
- Log limits: 8 KiB per entry, 1,000 entries per trial, and 256 KiB total per trial. Invalid or excess entries are misuse ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/trial-logs.md)).
- Use [run redaction](#redact-recorded-evidence) to remove private data from reports and core's runner diagnostics.

#### `TrialPolicy`

- `Verdict` is `'all' | 'majority' | { atLeast: number }`. Missing, `undefined`, or `null` policy fields take their defaults.
- Policy counts must fit finite doubles so `RunStarted.policy` is valid JSON. Python rejects larger integers before reporters or tasks start.

| Field          | Default | Meaning                                                                              |
| -------------- | ------- | ------------------------------------------------------------------------------------ |
| `trials`       | `1`     | Maximum counted trials; an integer of at least 1.                                    |
| `verdict`      | `'all'` | Required passes: all, more than half, or `atLeast`. `atLeast` is 1 through `trials`. |
| `earlyStop`    | `true`  | Stop when remaining trials cannot change the verdict.                                |
| `errorRetries` | `0`     | Extra trials after `error` outcomes. Errors do not count toward `trials`.            |

- When early stop ends a failing case early, the case reason says `earlyStop ended the case`. Set `earlyStop: false` to request all counted trials.

### Running and options

- `runEval(definition, options?)` runs the selected cases, finishes checks and reporters, and returns `Promise<RunResult>`. Cases can run concurrently; trials of one case stay sequential.
- `RunOptions` is `StartRunOptions` plus `concurrency` (`runEval` only). Adapter authors use `startRun` and `Run` from [`@trialkit/core/adapter`](#runner-adapters).

| `StartRunOptions` / `RunOptions` field | Default   | Meaning                                                                                                                                             |
| -------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trialTimeoutMs`                       | `120000`  | Per-trial limit in milliseconds, 1 through 2147483647. A timeout is an `error`.                                                                     |
| `runTimeoutMs`                         | Off       | Whole-run case-execution limit in milliseconds, 1 through 2147483647.                                                                               |
| `maxErrors`                            | Off       | Stop after this positive number of error trials, retries included.                                                                                  |
| `reporters`                            | None      | `readonly Reporter[]` that receive events.                                                                                                          |
| `redact`                               | Off       | `Redact` function that replaces recorded evidence before every reporter. See [Redact recorded evidence](#redact-recorded-evidence).                 |
| `filter`                               | All cases | `CasePredicate`; non-matching cases are `skip`. A throw stops the run, and `runEval` rethrows it. In `describeEval`, the case input is `undefined`. |
| `sample`                               | Off       | `SampleOptions` (`{ cases, seed }`): limit the number of cases before `filter`, grouped by tag set.                                                 |
| `signal`                               | None      | `AbortSignal` for the run. Running trials error; unstarted work makes the run incomplete.                                                           |
| `labels`                               | `{}`      | String-valued run labels recorded by `RunStarted`.                                                                                                  |
| `config`                               | None      | Plain JSON object recorded with a hash; see [The config of a run](#the-config-of-a-run).                                                            |
| `partialChecks`                        | `'skip'`  | Outcome when a covered case did not run: `'skip'` or `'fail'`.                                                                                      |
| `tokenBudget`                          | No budget | Positive limit for input plus output tokens reaching `addUsage`. Running trials finish; later work does not start.                                  |
| `concurrency`                          | `1`       | `RunOptions` only: an integer of at least 1, or `Infinity`.                                                                                         |

- **Options and registration:**
  - `undefined` means "not supplied". `null` also means "not supplied" for options other than `sample`.
  - Core checks option keys first (an unknown key gets a hint), reads each supported property once, then validates the values. A getter that changes another option is unsupported.
  - Read order: `reporters`, `redact`, `trialTimeoutMs`, `runTimeoutMs`, `maxErrors`, `labels`, `config`, `filter`, `sample`, `signal` (not in suites), `partialChecks`, `tokenBudget`. Then `concurrency` (`runEval`); `name` and `concurrency` (`createSuite`); or `task`, `trials`, `verdict`, `earlyStop`, `errorRetries`, `checks`, `name`, `concurrent` (`createTestSuite`).
  - Pass `controller.signal`, not the `AbortController`. Pass reporters in an array.
  - Registration snapshots case rows, ids, marks, the task, and the lists of scorers and set checks before hashing. Later edits to them do not change the registered run. `evalSuite` registers at declaration.
  - Tags and metadata are copied before validation. Metadata values are strings, finite numbers, or booleans. Validation rejects own enumerable `toJSON` methods and omits non-enumerable ones without calling either.
- **`sample`:** Use `sample: { cases: 20, seed: 'pr' }` in `runEval`, `evalSuite` or `describeEval`. Set `cases` to a positive safe integer and `seed` to a non-empty string. Cases outside the sample do not run or enter checks. For the PR/main split, see [the guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#sample-cases-on-pull-requests).
- **`filter`:**
  - `filter` is synchronous. Async functions fail at creation; returned promises or thenables are refused before truthiness conversion and have their rejection observed.
  - A throwing filter emits no events for its case and sets `stoppedBy: 'error'` unless an earlier cause won.
  - When `runEval` observes a filter throw, it stops new dispatch, aborts active trials, finishes the run, and rethrows. Concurrent cases can start before that.
  - With `startRun`, a filter throw does not block later `runCase` calls.
- **Stop causes, deadlines, and `close()`:**
  - `RunSummary.stoppedBy` is `'tokenBudget'`, `'runTimeout'`, `'maxErrors'`, `'signal'`, or `'error'`, set only when that cause blocked work or cut unsettled work before finish began.
  - A caller abort that cuts a running trial before finish makes the run non-OK, even after a decided verdict or with no retries left.
  - Settled work keeps its result and adds no stop flag. Passing the same caller signal to `runCase` does not make a run-wide abort case-only.
  - A trial returning in response to its own deadline still records a timeout with no scores.
  - The captured clock decides when a run or trial is overdue at callback entry (including hook-delayed bodies) and settlement. Equality is on time.
  - An abort takes effect when core sees it, not at its source timestamp. Later aborts or deadlines cannot replace an already observed cutoff ([abort ordering](https://github.com/lzehrung/trialkit/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters)).
  - TypeScript measures deadlines with `performance.now()`. A frozen clock (for example, partial fake timers) delays timeouts until it advances.
  - Suite `close()` stops new dispatch immediately, aborts active cases, and blocks new tests from opening a run.
  - If a serial case's filter closes the suite, that case fails its runner test without starting a task or recording a result.
  - If initialization already started, `close()` waits for that run and its reporters.
  - `Run.finish()` disarms the run deadline and stops new evidence, usage, and stop causes before set checks start. Active trials keep their own deadlines and return results to their callers.
  - Closing is the designed end of a suite, not caller cancellation: it adds no `stoppedBy: 'signal'`, even when `concurrency > 1`.
  - Look-ahead cases settle in `error` before `RunCompleted`. `close()` reports any failure that a look-ahead case's test did not report.
  - Concurrent or reentrant calls to the same suite test join one in-flight execution and get the same report. Later calls replay it.
  - `evalSuite` captures its trial policy at declaration and uses it on lazy start to validate checks, run trials, and report results. Custom `atLeast` values are read once and validated before use.

#### Redact recorded evidence

To keep passing outputs out of your history, use `omitPassingOutputs()` as `redact`:

```ts
import { omitPassingOutputs, type RunOptions } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';

export const options: RunOptions = {
  reporters: [jsonlFile({ dir: 'eval-results' })],
  redact: omitPassingOutputs(),
};
```

- Pass `redact` to `runEval`, `startRun`, `evalSuite` or `describeEval`. `omitPassingOutputs({ maxChars })` also clips long non-passing outputs. The default is no cap.
- A custom `Redact` takes a `RedactionRecord` and returns its replacement synchronously. Compose policies with `redact: (record) => omitOutputs(scrub(record))`, where `omitOutputs = omitPassingOutputs()` and `scrub` is your hook.
- Tasks, scorers and judges see the original data. Reporters and core's runner diagnostics use the replacement. An invalid policy replaces the affected evidence with a safe marker and fails the run without changing its verdicts. See the [redaction contract](https://github.com/lzehrung/trialkit/blob/main/spec/redaction.md) for the exact fields and limits.

#### The config of a run

- `config` records settings under test; core does not apply them. Keep secrets out of `config` or replace them with [run redaction](#redact-recorded-evidence).
- Core refuses members that JSON drops (`undefined`, functions, symbols). The materialized root must be a plain object; nested hooks like `Date` keep their JSON values.
- Core serializes `config` once: at launch for `runEval` and `startRun`, and at declaration for suites.
- That snapshot sets `RunStarted.config` and `configHash` (`sha256:` plus canonical JSON hash). The CLI groups and compares runs by `configHash`.

#### Compare configs

Use `forConfigs(configs, run)` to declare the same eval for different models or prompts. For Vitest, put this in `greeting.eval.test.ts`:

```ts
import { forConfigs } from '@trialkit/core';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';

const configs = [
  { suffix: '.', labels: { style: 'plain' } },
  { suffix: '!', labels: { style: 'excited' } },
];

forConfigs(configs, ({ suffix }, options) =>
  describeEval('greeting', { ...options, task: (text: string) => text + suffix }, (it) => {
    it('keeps the greeting', async ({ run }) => {
      expect(await run('Hello')).toContain('Hello');
    });
  }),
);
```

Run `npx vitest run greeting.eval.test.ts`, then `npx trialkit report eval-results --by style`.

For a script, pass the same options to `runEval`:

```ts
import { defineEval, forConfigs, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { includes } from '@trialkit/scorers';

const configs = [
  { suffix: '.', labels: { style: 'plain' } },
  { suffix: '!', labels: { style: 'excited' } },
];

await Promise.all(
  forConfigs(configs, ({ suffix }, options) =>
    runEval(
      defineEval({
        name: 'greeting',
        dataset: { cases: [{ id: 'greeting', input: 'Hello', expected: 'Hello' }] },
        task: (text) => text + suffix,
        scorers: [includes()],
      }),
      { ...options, reporters: [jsonlFile({ dir: 'eval-results' })] },
    ),
  ),
);
```

- Both arguments are required. Each config needs a `labels` map of strings. The list must not be empty, and each map must be distinct. The helper copies all label maps before it calls `run`.
- The helper returns one callback result per config in input order. It does not await promises or set trial policy. Use a runner's `withDefaults` to share trial policy.
- Use `report --by style` for separate series. `compare --by style` pairs the same label values across two histories. To compare different values, pass one history per config and use `--by=` to pair by eval name. See the [config comparison contract](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#config-comparisons).

For example, run this from the repository root to compare the two recorded classifier models:

```sh
pnpm --filter example-compare-models exec trialkit compare \
  history/compare-classify/z-ai-glm-5.3-flash \
  history/compare-classify/inclusionai-ling-3.0-flash \
  --by= --format text --out -
```

### Outcomes

`TrialOutcome` is `'pass' | 'fail' | 'error'`; `CaseOutcome` adds `'skip' | 'xfail' | 'xpass'`; `CheckOutcome` is `'pass' | 'fail' | 'error' | 'skip'`.

| Subject | Outcome rule                                                                                                                                                                                                                                                |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Trial   | `pass` when every score passes; `fail` for a failed score or ordinary uncaught exception; `error` for infrastructure, timeout, abort, or trialkit misuse.                                                                                                   |
| Case    | `pass` or `fail` when counted trials decide the policy; `error` when no verdict can be reached (including interrupted, undecided cases); `skip` for a mark, filter, budget, `ctx.skip`, or unstarted case; `xfail` and `xpass` transform a decided verdict. |

- Follow the [classification rules](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md) for task, scorer, set-check, and test-body errors.
- A case that skips later keeps its earlier trial counts.
- `RunSummary.ok` is `false` for a failure, an error, an early stop, a run with no case verdict, a partial check caused by a running skip, or a run-level `error`.
- See [Set checks](#set-checks) for check outcome rules.

#### When a case stops

- A decided verdict stands regardless of later errors, guards, aborts, `finish()`, or `ctx.skip()`. For example, with `verdict: 'all'`, `trials: 3`, and `earlyStop: false`, a `fail` then an `error` is a `fail`.
- Exceptions: a refused runner feature or cumulative usage overflow ends the case in `error` even after a decided verdict.
- When the verdict is still open, the stop cause sets the outcome:

| Cause                                                                                           | Outcome | Reason                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `error` trials outnumber `errorRetries`, even when a guard also fired                       | `error` | The error of the last trial, `<name>: <message>`. An abort that ended the last retry shows as `AbortError: ...`.                                                                       |
| A run guard (`runTimeoutMs`, `maxErrors`) or the token budget keeps another trial from starting | `skip`  | `<cause> before the verdict`: the cause is `run timed out after <n> ms`, `error limit of <n> reached` or `token budget of <n> reached`. A case that did not start has the cause alone. |
| The run signal aborts                                                                           | `error` | `run aborted before the verdict` (`stoppedBy` is `'signal'`).                                                                                                                          |
| The signal of `runCase` aborts                                                                  | `error` | `case aborted before the verdict` (no `stoppedBy`).                                                                                                                                    |
| `finish()` ends the run while the case runs                                                     | `error` | `run finished before the verdict`. Nobody records that result.                                                                                                                         |
| `ctx.skip(reason)` (`pytest.skip(reason)` in pytest), with accepted usage                       | `skip`  | The reason of the call.                                                                                                                                                                |

- `; last error: <name>: <message>` follows an abort or `finish()` reason only when the last recorded trial ended in `error`. Errors superseded by a later trial are omitted.
- A normal `skip` keeps earlier trial counts and accepted usage. Its own trial is uncounted, emits no `TrialCompleted`, and starts no later trial. See [usage](#trialcontext) for overflows during a skip.

### Set checks

- `rate({ name, where?, over? })` builds a `SetCheck` with `atLeast(threshold)` for an absolute threshold or `notWorseThan({ passes, n })` for a baseline.
- `name` must be non-empty; `where` (when given) must be a function, not `null`. `tag(name)` returns a `CasePredicate` for tagged cases.

| `RateOptions` field  | Default               | Meaning                                                                            |
| -------------------- | --------------------- | ---------------------------------------------------------------------------------- |
| `name`               | Required              | Unique check name.                                                                 |
| `where`              | All non-skipped cases | Cases covered by the check.                                                        |
| `over`               | `'cases'`             | `'cases'` counts passing decided cases; `'trials'` counts passing counted trials.  |
| `atLeast(threshold)` | Required              | A number from 0 through 1. Check data includes the counts and 95% Wilson interval. |

- `notWorseThan` takes integer baseline counts (`0 <= passes <= n`, `n >= 1`). It fails only when the entire 95% Newcombe interval of change is below zero; its data holds both counts and the interval.
- Wilson and Newcombe intervals assume independent observations. Use the same slice and measurement for both runs.
- `over: 'trials'` is refused when `earlyStop` is `true` and `trials > 1` (across ESM and CommonJS), because stopping changes case weights. Set `earlyStop: false` for fixed trials.
- A trial-rate check refuses an eligible `pass`/`fail` observation total beyond the finite-double range as misuse; use fewer cases or trials.
- Case rates suit must-pass slices, while trial rates detect drift missed by saturating verdicts. Neither removes correlation across repeated trials.

`mean({ name, scorer, where? })` gates the mean `value` of one scorer. `.atLeast(threshold)` takes a number from 0 through 1 and is required.

```ts
import { mean, tag } from '@trialkit/core';

export const check = mean({ name: 'tone', scorer: 'quality', where: tag('support') }).atLeast(0.8);
```

| `MeanOptions` field | Default               | Meaning                                    |
| ------------------- | --------------------- | ------------------------------------------ |
| `name`              | Required              | Unique check name.                         |
| `scorer`            | Required              | The `name` of the scorer to average.       |
| `where`             | All non-skipped cases | Cases covered by the check, as for `rate`. |

- The mean covers every score of that scorer in the pass and fail trials of the covered cases. Error trials add none. Check data holds `mean`, `n` (the number of scores) and `threshold`.
- It needs fixed trials, as `over: 'trials'` does: `earlyStop: true` with `trials > 1` refuses it, and a short trial sample is partial.
- A trial that has no score from the scorer ends the check in `error` (misuse): a wrong scorer name, a task that threw, or a body that did not score. A missing score never counts as 0 and never drops out of the mean. A check with no counted trial ends in `error`, never `skip`: every covered case is `xfail` or `xpass`, or none ran. It passes when `mean >= threshold - 1e-12`: a mean that rounding puts at most 1e-12 below the threshold still passes.

Checks run after all cases of their eval. Core decides these outcomes before calling `evaluate` (first matching row wins):

| Situation                                                                                                                                                             | Outcome and reason                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| No case is covered: none matches `where`, or every match has a `skip` mark (left out by design)                                                                       | `error`, `no cases match`: a misconfigured check, not a quality result                                                  |
| A covered case has no result or ended in `skip` (a name filter, a shard, a runner skip, `filter`, `ctx.skip`, the token budget, or a check that ran before the cases) | `skip`, or `fail` with `partialChecks: 'fail'`, for a CI job that requires every check; `partial: <k> of <n> cases ran` |
| A covered case ended in `error`                                                                                                                                       | `error`, `<k> of <n> cases errored`: its quality is unknown                                                             |
| Every covered case ended in `xfail` or `xpass`                                                                                                                        | `skip`, `every covered case is xfail or xpass`                                                                          |
| A built-in trial-rate check has too few counted trials for a decided case                                                                                             | `skip` or `fail`, as above; `partial: <observed> of <requested> trials ran`                                             |

- A `mean` check with no counted trial is `error` in every row above, never `skip`: a gate without evidence never passes.
- Otherwise, `evaluate` receives covered `pass` and `fail` cases (`xfail` and `xpass` cases are excluded).
- `where` and `evaluate` are synchronous. Async functions fail early; returned thenables are observed and refused as misuse. Callback errors do not block reporter finalization.
- A throwing `where`, or an `evaluate` that throws an infrastructure value, ends the check in `error` (`the check threw: <message>`). Any other thrown value is a `fail` with its message as the reason. An invalid returned score is an `error`.
- Checks read case results recorded in the same process. Run `set checks` last: it ends the run, so any case test running after it throws.
- Missing trial observations keep the run non-OK even if another case also did not run.
- The checks test reports a failure once. If interrupted or skipped before reporting, suite `close()` reports it instead and names any incomplete skipped check with its observed/requested trial counts.
- Overlapping checks count each covered runtime skip once. `close()` reports them in dataset order and ignores skips outside the partial checks' slices.

### Errors

| Export                                     | Contract                                                                                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `infrastructureError(message, { cause? })` | Returns an `Error` named `InfrastructureError`, for an outage that your code identifies, such as a client that reports an HTTP failure as a plain error. |
| `isInfrastructureError(value)`             | Detects that brand and known infrastructure shapes safely across realms and package copies.                                                              |

- The classifier detects timeouts, aborts, connection errors, exhausted SDK retries, network codes, `TypeError: fetch failed`, and integer HTTP `status` or `statusCode` values in `400`–`599` on an error or its `response`.
- It follows `cause`, `lastError`, and `errors` breadth-first for at most 3 links and 64 values. See [the error contract](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md#error-classification) for the full list and Python scorer cancellation rules.
- `TrialResult.errorClass` and `CheckResult.errorClass` are `'infrastructure'` or `'misuse'` when classified, and absent for passes or ordinary failures.
- Core records `errorClass` before serialization strips brands and HTTP status fields. Older histories stay unclassified; `compare` never infers it from text. Schema version 1 is unchanged.

### Results

| Export        | Contract                                                                                                                                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RunResult`   | `runId`, `evalName`, `datasetId`, `datasetHash`, ordered `cases` and `checks`, `summary`, and non-fatal `reporterErrors`.                                                                                  |
| `RunSummary`  | Outcome counts, `ok`, `durationMs`, aggregate `usage`, optional `usageBy`, optional `stoppedBy`, and optional `error` (`{ errorClass: 'misuse', message }`: a failed `redact` policy; no verdict changes). |
| `CaseResult`  | `caseId`, tags, outcome, optional reason and input hash, trials, and pass, failure, and error counts.                                                                                                      |
| `TrialResult` | Trial number, outcome, scores, duration, attachments, optional usage, `usageBy`, spans, metrics, trace id, `ErrorInfo`, and optional `errorClass`.                                                         |
| `CheckResult` | Name, outcome, optional value, reason, JSON data, and optional `errorClass`.                                                                                                                               |
| `Attachment`  | Name and JSON value.                                                                                                                                                                                       |
| `ErrorInfo`   | Error name, message, optional stack, and optional cause chain.                                                                                                                                             |

- Completed case identities, verdicts, and trial evidence are read-only before checks or callers see them.
- Score and attachment validation keeps the checked snapshot. `score()` returns a sealed `Score`, while the scorer's `ScoreValue` stays mutable.

### Events and reporters

- Every `TrialkitEvent` has `schemaVersion`, `runId`, and an ISO-8601 `time` from a monotonic clock (`performance.timeOrigin + performance.now()`), so system-clock jumps cannot reorder events.
- Events for one run start with `RunStarted`, preserve per-reporter order, and end with `RunCompleted`. Concurrent cases can interleave.

| Export            | Event or contract                                                                                                                                                                                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RunStarted`      | Eval, full dataset id, hash and size, library version, resolved policy, labels, optional config and config hash, and optional `sample` with the selected ids.                                                                                               |
| `CaseStarted`     | Case id and tags.                                                                                                                                                                                                                                           |
| `TrialStarted`    | Case id and trial number.                                                                                                                                                                                                                                   |
| `TrialCompleted`  | `TrialResult` without attachments, plus the case id; optional `errorClass` for error outcomes.                                                                                                                                                              |
| `AttachmentAdded` | Case id, trial, name, and value.                                                                                                                                                                                                                            |
| `CaseCompleted`   | Case outcome, counts, optional reason, input hash, `test` runner selector, and tags for a sampled case that did not start.                                                                                                                                  |
| `CheckCompleted`  | A `CheckResult`, including optional `errorClass` for an error outcome.                                                                                                                                                                                      |
| `RunCompleted`    | The `RunSummary` and optional `openCaseIds` for cases that started but did not complete when `finish()` closed the run.                                                                                                                                     |
| `Reporter`        | `onEvent(event, signal?)` and optional `close()`. The run-scoped signal aborts when delivery times out. `close()` runs once per run after its last event, unless the event queue times out. A reporter error is recorded once and never changes an outcome. |
| `SCHEMA_VERSION`  | `1`; bump it only for breaking event-shape changes. Readers must ignore unknown fields.                                                                                                                                                                     |

- In TypeScript, `RunSummary` always includes `usage`. However, the schema does not require `summary.usage`, so readers must accept `RunCompleted` without it.
- Open cases do not enter terminal case counts. Earlier trial events stay in the history, and `finish()` neither waits for open cases nor admits late work events.
- Each reporter gets its own event evidence, detached from results and other deliveries.
- A synchronous `onEvent` can block trials while their time limits keep running.
- At run end, each reporter gets its own [drain deadline](https://github.com/lzehrung/trialkit/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters), separate from `runTimeoutMs`. Check `reporterErrors` as well as `summary.ok`.
- An optional reporter `close` must be a function when present and not `null`; core validates this before work starts.
- In Python, a reporter that cancels its own callback records a reporter error rather than caller cancellation; the event queue stops, and `close` can still run.

| Export or option                                                   | Default                                    | Contract                                                                                                |
| ------------------------------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `ConsoleReporterOptions` / `consoleReporter({ write?, verbose? })` | `write`: `console.log`; `verbose`: `false` | Prints a run summary and non-passing cases. `verbose` also prints passing cases and bounded trial logs. |
| `jsonlSink(sink)`                                                  | —                                          | Writes one JSON event plus a newline through a `LineSink`. Keeps no per-run state.                      |
| `LineSink`                                                         | `close`: absent                            | `write(line)` and optional `close()`. A shared sink must tolerate one close per run.                    |

### Model port

| Export                       | Contract                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ModelClient`                | `id` is `<provider>:<model>`; `generate(request, signal?)` resolves to a `ModelReply`.                                                                        |
| `ModelMessage`               | `role` is `'system'`, `'user'`, or `'assistant'`; `content` is text.                                                                                          |
| `ModelRequest`               | Required `messages`; optional `jsonSchema` (`{ name, schema }` for structured output), `temperature`, and `maxOutputTokens` (provider settings). No defaults. |
| `ModelReply`                 | `text`, the provider-reported `model`, optional parsed `json`, and optional `TokenUsage`.                                                                     |
| `fromFunction(id, generate)` | Builds a `ModelClient` from an app or test function. `id` must be non-empty and `generate` must be a function.                                                |

The decision port is separate from text generation. See [Decision models](https://github.com/lzehrung/trialkit/blob/main/spec/decisions.md).

| Export                             | Contract                                                                                                                                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DecisionClient`                   | `id` and `decide(request, signal?)` resolving to a `DecisionReply`.                                                                                                   |
| `DecisionRequest`                  | JSON `state` (`JsonValue`) and named `DecisionQuestion` entries: `yesNo`, `score` with ordered `levels`, or `choice` with `options`.                                  |
| `DecisionReply`                    | Reply `model`, named `DecisionAnswer` entries (yes probability or probability distribution, plus optional confidence for `score` and `choice`), and optional `usage`. |
| `fromDecisionFunction(id, decide)` | Adapts a function into a `DecisionClient`.                                                                                                                            |

### Streaming

- `fromStream(stream, collect)` builds a `Task` from `(input, ctx) => AsyncIterable<chunk>`. Both arguments must be functions.
- It reads chunks in order, records `firstChunkMs` after the first chunk, stops reading on `ctx.signal`, calls `return()` on every exit without awaiting its result (a stuck source may never return), and calls `collect(chunks)` once at the end.
- A synchronous iterable, invalid iterator, or non-object `next()` result ends the trial in `error`.
- `withUsage(task, usage)` wraps a `Task`, calls `usage(output)` to record a `UsageInput`, and returns the unchanged output.

### Agent spans

- `Span` records a finished agent operation without an OpenTelemetry dependency or global tracer.
- Append-time ID checks scan the accepted ID set. Rejected spans reserve no ID or parent, so a retry may reuse the ID.

| Export                              | Contract                                                                                                                                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Span`                              | Non-empty `name`, unique 1–64-character `spanId`, JSON `attributes`, and `status: 'ok' \| 'error'`; optional `parentSpanId`, `start`, and `end`. Parents must be recorded first; times are non-negative, trial-relative milliseconds. |
| `SpanAttributes`                    | Readonly JSON key-value mapping, including GenAI semantic-convention keys.                                                                                                                                                            |
| `toolCallsOf(spans)` / `ToolCall`   | Projects `execute_tool` spans in record order: name, arguments, result, span id, index, and optional error flag. Absent attributes and JSON `null` both read `null`; `hasArguments` and `hasResult` tell them apart.                  |
| `modelCallsOf(spans)` / `ModelCall` | Projects `chat` and `generate_content` spans in record order: name, model, span id, and index.                                                                                                                                        |

- `ctx.span` snapshots valid input. A trial accepts up to 1,000 spans and 1,048,576 UTF-8 bytes ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/agent-spans.md)). Captured tool arguments, results, and messages can be sensitive.
- `spansOfAiSdk(result)` in `@trialkit/core/ai-sdk` converts steps from a completed AI SDK v6 or v7 `generateText` result, or a consumed `streamText` result, into spans (no AI SDK package required).
- It returns a promise; record each span with `ctx.span`. It removes cumulative earlier messages on recognized v6 results (v7 and step-local results keep repeated messages) and captures assistant messages, tool arguments, and results.
- Subpath roles: `@trialkit/core/ai-sdk` converts AI SDK results to spans; `@trialkit/judge/ai-sdk` is a model client; `@trialkit/core/otel` imports spans; `@trialkit/report-otel` exports events. All use web APIs and need no Node file APIs.

#### OpenTelemetry import

`spansOf(readableSpans, options?)` of `@trialkit/core/otel` converts finished OpenTelemetry SDK 2.x spans that you collected. It reads no global provider and needs no OpenTelemetry package.

| Export or option              | Default | Contract                                                                                                                                                                                                     |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SpanContext`                 | —       | `traceId` and `spanId`.                                                                                                                                                                                      |
| `ReadableSpan`                | —       | A finished span: `name`, `spanContext()`, optional `parentSpanContext`, `startTime` and `endTime` tuples, `status`, `attributes`, and `ended`.                                                               |
| `SpansOfOptions` / `origin`   | Omitted | Non-negative finite epoch milliseconds (`origin <= span.start`). Sets trial-relative `start` and `end`; omit to leave times off.                                                                             |
| `SpansOfOptions` / `originNs` | Omitted | The origin as a bigint in epoch nanoseconds (`originNs >= 0`), for an origin that milliseconds cannot hold exactly. Give `origin` or `originNs`, not both.                                                   |
| `spansOf`                     | —       | Needs one trace, validates ids, times, and status, puts parents before children, detaches uncollected parents, ignores resources/events/links, and JSON-decodes the 6 standard `gen_ai.*` string attributes. |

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

- `wilson` and `rateDifference` throw `RangeError` (Python: `ValueError`) unless counts are whole numbers with `0 <= passes <= n`.
- `passRates` counts passing trials out of counted trials for decided `pass` and `fail` cases. Cases ending in `error`, `skip`, `xfail`, or `xpass` are excluded.
- `passAtK` and `passHatK` sample without replacement and require whole numbers `0 <= passes <= n` and `1 <= k <= n` (else `RangeError`). `passHatK` returns at once for `passes < k` and for `passes === n`; `passAtK` returns at once for `passes === 0`, `k === 1` and `k > n - passes`. Otherwise the work grows with `k`.
- `passAtK` sums rare success chances directly to avoid rounding to zero when subtracting the failure chance from 1.
- Do not apply `passAtK` or `passHatK` to multi-trial cases with `earlyStop`: stopping biases the sample. The CLI `--k` option refuses those estimates.

### JSON values

- Accepted types: plain objects, arrays, strings, finite numbers, booleans, `null`, and `toJSON` values such as `Date`.
- Refused types: class instances, `Map`, `bigint`, non-finite numbers, and cycles.
- Nesting limits (500 levels max per JSON line): attachment, config, and set-check `data` allow 499; case fields allow 498; scorer `data` allows 497 ([levels](https://github.com/lzehrung/trialkit/blob/main/spec/values.md#values-that-are-not-json)).
- Dataset and config hashes refuse lone surrogates; attachments and score data keep them.

### Cases from rows

- `casesFromRows(rows, options)` validates in-memory rows (from a database or API) using [`readCases`](#cases-from-a-file) rules and returns new cases in row order.
- Known readonly row arrays infer input and expected types (excluding `null` optional expectations). The fallback `casesFromRows<I = unknown, E = unknown>(rows: unknown, options): EvalCase<I, E>[]` keeps unknown sources `unknown`; explicit type parameters state trust without validating types at runtime.
- It reads no file and leaves `rows` unchanged. Tags and metadata are copied; `input` and `expected` stay shared. Optional `null` fields count as absent.

`CaseRowsOptions` has these fields:

| `options` field | Default  | Meaning                                                                                                  |
| --------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `source`        | Required | A non-empty string naming the row source: a file path, `tickets-api`, or a table name.                   |
| `lines`         | None     | One positive integer per row: the line of the row in the source. Without it, messages give a row number. |

```ts
import { casesFromRows } from '@trialkit/core';
import { db } from './database.js'; // your app's client, with query returning an array of rows

const cases = casesFromRows(await db.query('select id, input, expected from eval_cases'), {
  source: 'eval_cases table',
});
```

- Validation errors throw `TypeError`: `<source>:<line>: <reason>` with `lines`, or `<source>: row <n>: <reason>` (1-based) without `lines`.
- Non-array or empty inputs throw `<source>: cases must be an array` or `<source>: no cases` ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-rows)).

### Node files

- `@trialkit/core/node` uses file APIs and runs on Node.js, Bun, and Deno without a global Node `Buffer`.
- Adapter helpers in this subpath: `runFileOpener`, `withDefaultReporters`, and `createEvalMatchers`.
- `runFilePath(options, reporter, extension)` validates file options and returns a function mapping `{ evalName, runId }` to the final path without creating files. File reporters use it to publish completed drafts.

| Export                                        | Contract                                                                                                                   |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `RunFileOptions`                              | Exactly one non-empty `{ dir }` or `{ path }`. A directory gets one exclusive file per run; a path must not exist.         |
| `jsonlFile(options)`                          | A `Reporter` that writes one JSON Lines file per run.                                                                      |
| `junitFile(options)`                          | A `Reporter` that writes one JUnit XML file per run; see [JUnit XML](#junit-xml).                                          |
| `runFileOpener(options, reporter, extension)` | Validates file options once and returns an exclusive `FileHandle` opener for a custom file reporter.                       |
| `withDefaultReporters(options)`               | Adds `jsonlFile({ dir: 'eval-results' })` when `reporters` is absent, `undefined`, or `null`; `reporters: []` stays empty. |

- Directory mode names files `<slug>.<run id>.<extension>`. The slug replaces characters outside Unicode letters, digits, `_`, `.`, and `-` with `-`, cut at a UTF-8 character boundary within 200 bytes. The run id keeps names unique.
- A drain timeout can leave an incomplete file. See the [run-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md) for write and cleanup rules.

#### JUnit XML

`junitFile(options)` writes one JUnit XML file per run, so CI can show evals as test results. It returns a `Reporter`, takes the `RunFileOptions` above, and writes when the run completes. It keeps state per run and can serve concurrent runs. An existing output file is a reporter error and stays unchanged.

```ts
import { runEval } from '@trialkit/core';
import { junitFile } from '@trialkit/core/node';
import { evaluation } from './evaluation.ts'; // your app's eval definition

await runEval(evaluation, { reporters: [junitFile({ dir: 'reports' })] });
```

- In a runner suite, `reporters` replaces the default file. Add `jsonlFile({ dir: 'eval-results' })` if you need it.
- Reporter errors appear in `RunResult.reporterErrors` and do not change outcomes.
- Publish the XML with a CI test-report action. On GitHub Actions, use `if: always()` to publish after a failure.
- Publication needs filesystem hard links. If a write or close fails, fix the cause and retry: there is no final file. See the [reporter contract](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md) for publication and cleanup rules.

| Option | Default | Meaning                                                                                                          |
| ------ | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `dir`  | None    | Create the directory and write `<eval name>.<run id>.xml`, with the same name rule as `jsonlFile`.               |
| `path` | None    | Create parent directories and write exactly this path. An existing file is a reporter error and stays unchanged. |

Give exactly one of `dir` or `path`, as a non-empty string. Otherwise `junitFile` throws `TypeError`.

The reporter writes one `<testsuite>` named after the eval:

- **Attributes:** case counts and the run start `timestamp`.
- **Required properties:** `dataset.hash`, `trialkit.run_id`, and `trialkit.ok`.
- **Optional properties:** `trialkit.stopped_by`, `trialkit.config_hash`, and one `label.<key>` per run label.
- **Identities:** cases, set checks, and the run verdict use separate XML identities. See the [reporter contract](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md) for exact encoding and ordering.

| Outcome                         | Element                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------------ |
| `pass`                          | None.                                                                                |
| `fail` / `error`                | `<failure>` / `<error>` with reason and non-passing trial, score, and error details. |
| `skip`                          | `<skipped>` with reason.                                                             |
| `xfail`                         | `<skipped>` with `known failure: <reason>`.                                          |
| `xpass`                         | Pass with the reason in `<system-out>`.                                              |
| Check `fail` / `error` / `skip` | Same elements. Only `fail` and `error` include the check value when present.         |

Case times are in seconds with three decimals. Checks have no time. Keep JSONL for full logs, check data, config contents, usage, cost and trial metrics. The XML holds only a bounded per-trial log excerpt in `<system-out>`.

#### Cases from a file

- `readCases(path)` synchronously reads one UTF-8 `.jsonl` or `.csv` file into ordered `EvalCase<unknown, unknown>[]`. It takes no options; optional type parameters assert types without runtime validation.
- JSON Lines requires `id` and `input`, and accepts `expected`, `tags`, `metadata`, `skip`, and `xfail`.
- CSV requires `id` and `input` columns. `expected` and semicolon-separated `tags` are optional; empty cells are absent; other columns become string metadata.
- Invalid, empty, or duplicate rows throw `TypeError` with path, physical line, and reason. Unreadable files throw an `Error` naming the path with the system error as `cause` ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-a-file)).

#### Reading JSON Lines files

- `readRuns(paths, options?)` returns `AsyncIterable<FileRuns>` from non-empty file or directory paths. Missing named paths throw when iteration starts ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md)).
- `FileRuns` holds `file`, fresh `runs`, `problems`, and optional `status` (`'unreadable'`, `'empty'`, or `'unusable'`; duplicate-only files stay usable).
- `ReadRun` holds `runId`, raw `events` (beginning with `RunStarted`), selected `attachments`, and `complete` (`RunCompleted` tag present, not necessarily a valid summary).
- `ReadProblem` holds `reason` and optional one-based `line`.
- `ReadEvent` guarantees a string `type`, non-empty `runId`, and `schemaVersion: 1`. Required fields are checked by tag (payload types are not), and future event types are kept.
- Selected attachments also have the `AttachmentAdded` tag and a matched string `name`.

| `ReadRunsOptions` field  | Default | Meaning                                                                                                                          |
| ------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `check`                  | None    | `(event) => reason \| null \| undefined`; a rejected event becomes a line problem.                                               |
| `attachments`            | None    | Attachment names to keep; other attachments are omitted.                                                                         |
| `runIds`                 | All     | Non-empty run ids to include; an empty list selects none. Excluded run ids are omitted silently before event fields are checked. |
| `attachmentNamesForCase` | None    | Keep attachment headers for this case id without their payloads, unless `attachments` names them explicitly.                     |

- `check` must be synchronous and sees only non-attachment events. Async functions fail early; returned thenables are observed and refused as misuse. Validate the fields your consumer reads:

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

The runtime-neutral `@trialkit/core/util` subpath exports these helpers (the root entry does not):

| Export                             | Contract                                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `canonicalJson(value)`             | Canonical JSON (UTF-16-sorted keys, ECMAScript numbers); throws for non-JSON values.                                     |
| `sha256Hex(text)`                  | Resolves to the SHA-256 of UTF-8 text as 64 lowercase hexadecimal characters. Rejects lone surrogates with `TypeError`.  |
| `trimText(text)`                   | Trims ECMAScript whitespace: U+FEFF yes, U+0085 and U+001C–U+001F no.                                                    |
| `describeValue(value)`             | Total, JSON-like text for messages, clipped to 200 characters.                                                           |
| `errorMessage(value)`              | A thrown value's string `message`, else `describeValue(value)`; works across realms.                                     |
| `misuseError(message, { cause? })` | A `TypeError` that core records as an `error`, for invalid datasets or options found by a scorer.                        |
| `isPlainObject(value)`             | True for object literals, null-prototype objects, and cross-realm equivalents; false for arrays, classes, and built-ins. |
| `scoreInterval(rate, n)`           | The 95% score interval for a rate and effective sample size; used for case-clustered pairwise estimates.                 |

- `scoreInterval` returns finite, ordered bounds in `[0, 1]` for every positive finite effective sample size, including subnormals.
- `@trialkit/core/internal` holds helpers shared across same-release trialkit packages with no compatibility guarantee.
- `@trialkit/core/internal/node` is the same-release Node-only internal entry. `discoverJsonlFiles(paths, onEmptyDirectory?)` shares history and trace discovery; the optional callback sees each empty directory before real paths are deduplicated.

### Unit tests of a scorer

`trialContext(options?)` from `@trialkit/core/testing` creates a `TestTrialContext` (taking `TrialContextOptions`) for direct scorer or task unit tests outside a run. It validates arguments as in a real trial, and `skip` throws.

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

- `TestTrialContext` tracks `attachments` (each `attach` and `log` in call order), `usage` (sum of `addUsage`, absent before first call), and `metrics` (last value per name). Unknown option keys throw `TypeError`.

## Runner adapters

- Vitest and Jest scoring matcher refusals stay misuse errors even when caught. A refused `.not.toPass()` calls no scorer and records no score.
- In test-form trials, recorded scores follow `score` call order, not concurrent completion order. Caught scorer skips record no score; the implicit `assert` score comes last.
- Both forms declare one runner test per case, then one `set checks` test when checks exist. Declare suites at top level in case order (`declare` runs immediately).
- Stock adapters write JSON Lines to `eval-results/` when `reporters` is omitted; pass `reporters: []` to disable.
- `bindSuiteDefaults(defaults, declareSuite, prepareOptions, concurrentRefusal?)` validates trial policy defaults and returns bound `describeEval` and `evalSuite` functions. `declareSuite` registers a `Suite`, and `prepareOptions` adds default reporters. Call-site options override shared fields. Pass a reason as `concurrentRefusal` if the runner cannot schedule cases concurrently.
- **For adapter authors:**
  - Create one `createSuiteScopes()` lookup per collecting context. Pass the file path (or `undefined` for fileless runners) to get its scope for `suite.testsFor(scope)`. See [registration contract](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#adapter-reports) for duplicate identities.
  - Call `select()` before tests run when selection is known, await each `run()`, map `TestReport`, and call `close()` in an unbounded after-tests hook (`close()` aborts abandoned trials).
  - To put a runner selector into `CaseCompleted.test`, add each test the runner will run to a `SelectorNames` (identity: the case, or `undefined` for a test that is no case), then look up the name of a case. A name is unusable for good once two different cases or a non-case test share it; `count` becomes `selectorMatches`.
  - Disable runner retries, timeouts and reordering. If `suite.concurrent` is true, schedule the case tests together and wait for all of them before the test marked `setChecks`.
  - `startRun(definition, options?)` is the low-level entry for adapters managing cases directly. Its `Run<I, E>` exposes `id`, the selected `cases` in dataset order, `runCase`, and idempotent `finish`. Pass a case from `run.cases` to `runCase`.
  - `runCase` looks up the registered case by id (ignoring replacement inputs, expected answers, or marks) and takes an optional case-only signal. Duplicate or unknown ids, and calls after `finish()`, fail without marking the run.

### Suites

| Export                                                              | Contract                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createSuite(definition, options = {}, caller = createSuite)`       | Creates a definition-form `Suite`, validates at declaration, and starts the run at the first test.                                                                                                                                                           |
| `createTestSuite(name, options, declare, caller = createTestSuite)` | Creates a test-form `Suite`; `declare` receives `EvalIt`.                                                                                                                                                                                                    |
| `createSuiteScopes()` and `SuiteScope`                              | Makes a lookup from the runner's file to a registration scope. For fileless runners, pass `undefined` to get the shared fileless scope.                                                                                                                      |
| `Suite`                                                             | `name`, `concurrent` (default `false`), `testsFor(scope)`, `select(names, testTarget?)`, and `close()`. The optional callback maps a case id to its `{ runner, file, name }` selector or `undefined`. `close()` rejects in the cases listed under the table. |
| `SuiteTest`                                                         | A case id or `set checks`, optional `mode: 'only' \| 'skip'` and `setChecks: true` (only for the set-check test), and a one-shot `run(signal?, hooks?)`.                                                                                                     |
| `TestReport`                                                        | `{ status: 'pass'; warning? }`, `{ status: 'skip'; message }`, or `{ status: 'fail'; error }`; case reports also carry outcome, trial-count text, and bounded logs on failure.                                                                               |
| `createTrialHooks(options)`                                         | Builds shared assertion-count and snapshot checks. Pass `expect` with the runner's `getState()` and `setState()`. Optional: `withinTrial`, `refused()` and `snapshotCount()` (defaults to the counts in `expect.getState()`).                                |

- A runner hook that throws ends the case in `error` without retrying; a body error passing through a hook keeps its ordinary classification.
- `it.for` uses the full expanded name as the case id ([expansion rules](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md)).
- `caller` is the app-facing adapter function (`evalSuite`, `describeEval`): failures lacking app frames inherit that call's frames so the runner points to the declaration.
- Both suite factories accept optional `policyDefaults` after `caller` (built-in defaults apply when omitted). `createTestSuite` also accepts `concurrentRefusal` (default: none) and refuses `concurrent: true` with that reason when given.
- Runner status mapping: `pass` → pass; `fail` and `error` → fail (preserving infrastructure and misuse error classes); `skip` and `xfail` → skip with reason; `xpass` → pass with warning.
- The `set checks` test fails on a failed or errored check, skips when every check skips, and otherwise passes (with a warning for partial skips).
- A check skipping because all covered cases are `xfail` or `xpass` is not partial. Unrelated runtime skips outside `where` do not fail `close()` or make `RunSummary.ok` false.
- `close()` rejects, and an adapter's closing hook fails the suite, when:
  - A reporter errors, the run hits an early-stop guard, or cases ran without a verdict.
  - Set checks fail or error without being reported, or `set checks` is filtered out or interrupted before reporting a failure.
  - A check is partial because a case skipped at runtime (runner-excluded cases do not fail it).
  - A trial-rate check skips with an incomplete sample, even if the runner excluded a separate case.
  - A `tokenBudget` is set, but no tokens were reported.

`SuiteOptions` inherits all [`StartRunOptions`](#running-and-options) fields except `signal` (pass `withDefaultReporters` to write `eval-results/` by default; both suite forms copy `labels` at declaration for identity and `RunStarted`), and adds:

| `SuiteOptions` field | Default   | Meaning                                                                         |
| -------------------- | --------- | ------------------------------------------------------------------------------- |
| `name`               | Eval name | Runner suite name.                                                              |
| `concurrency`        | `1`       | Definition form only: case concurrency, an integer of at least 1 or `Infinity`. |

- Requested cases and look-ahead cases share `concurrency`. At the default of `1`, requested cases run sequentially without look-ahead.
- A cutoff records queued waiting cases as skipped without calling `filter` or `task`; that skip counts in set-check coverage. `close()` alone records no skip and sets no `stoppedBy`.
- `close()` checks queued deadlines at entry time, not as each request leaves the queue.
- `EvalOptions<I, O>` configures `createTestSuite`: `SuiteOptions` without `concurrency`, plus required `task`, optional `checks` (default none), `concurrent` (default `false`) and `TrialPolicy` fields with their defaults.
- `CaseMarks` has optional `tags`, `metadata`, `skip`, and `xfail` (all absent by default).
- `EvalTestBody<I, O>` receives `EvalTestContext<I, O>`: `TrialContext` plus `run(input)` and `score(scorer, output, expected?)`. `score` accepts the scorer's output type; await both promises. In TypeScript, `run(input)` starts the task at the call; in Python it starts when awaited.

| Export           | Contract                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| `EvalIt<I, O>`   | Declares `it(name, body)`, marks, `for(rows)`, `only`, and `skip`; names become case ids.                          |
| `MatcherContext` | Matcher bridge for adapters: `score` follows the same pipeline; `reject` creates a misuse error.                   |
| `TrialHooks`     | Optional `withinTrial(matcher, body)` and `afterTrial()`; without hooks, core calls the body directly.             |
| `RefusedFeature` | `'expect.soft' \| 'expect.assertions' \| 'snapshot'`; return one from `afterTrial` to end the case in `error`.     |
| `SelectorNames`  | `add(name, identity)` records a test that the runner selects by `name`; `get(name)` returns `{ identity, count }`. |

- `createEvalMatchers()` in `@trialkit/core/node` creates an opt-in `toPass` matcher and its `withinTrial` hook. Call it once per adapter copy so concurrent and timed-out trials keep separate matcher contexts.
- The Python twin is `trialkit.core.adapter`; [`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) documents its runner integration.
