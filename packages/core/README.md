# @evalmany/core

Run eval cases, repeat trials, and record their verdicts. Core has no dependencies and separates wrong answers from outages and invalid evals.

## Example

Install with `npm install --save-dev @evalmany/core`.

```ts
import { defineEval, runEval } from '@evalmany/core';

const capitals = defineEval({
  name: 'capitals',
  dataset: { cases: [{ id: 'france', input: 'France', expected: 'Paris' }] },
  task: (country) => (country === 'France' ? 'Paris' : ''),
  scorers: [
    {
      name: 'exact',
      version: '1',
      score: ({ evalCase, output }) => {
        const pass = output === evalCase.expected;
        return { value: Number(pass), pass };
      },
    },
  ],
});

console.log((await runEval(capitals)).summary.ok); // true
```

- Writing tests? Use the [Vitest](https://github.com/evalmany/evalmany/blob/main/packages/vitest/README.md), [Jest](https://github.com/evalmany/evalmany/blob/main/packages/jest/README.md), or [`node:test`](https://github.com/evalmany/evalmany/blob/main/packages/node-test/README.md) adapter.
- To save a history, pass `reporters: [jsonlFile({ dir: 'eval-results' })]` ([file reporters](#node-files)).
- In a script that gates changes, check both `summary.ok` and `reporterErrors`.

## Subpaths

Requires Node.js 22.23.4+ and TypeScript 5.4+. The root and the subpaths below use web APIs except `/node`, which uses file APIs and also supports Bun and Deno.

| Import                   | Use                                                                         |
| ------------------------ | --------------------------------------------------------------------------- |
| `@evalmany/core`         | Definitions, `runEval`, checks, model ports, and console or sink reporters. |
| `@evalmany/core/node`    | [File reporters and readers](#node-files) and `createEvalMatchers`.         |
| `@evalmany/core/otel`    | [Import OpenTelemetry spans](#opentelemetry-import).                        |
| `@evalmany/core/ai-sdk`  | [Import AI SDK results as spans](#agent-spans).                             |
| `@evalmany/core/testing` | [Unit-test context](#unit-tests-of-a-scorer).                               |
| `@evalmany/core/util`    | [JSON, error, and statistics helpers](#utilities).                          |
| `@evalmany/core/adapter` | [Runner adapter API](#runner-adapters).                                     |

## API reference

### Definitions

`defineEval(definition)` returns its input unchanged to infer `I`, `O`, and `E`. `runEval` and suite factories validate the definition before any case runs.

| Type                      | Required fields and defaults                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `EvalDefinition<I, O, E>` | `name`, `dataset`, `task`, and at least one `scorers` entry; `checks` defaults to none. Set trial policy fields at the top level.       |
| `Dataset<I, E>`           | Nonempty ordered `cases`. `id` defaults to the eval name and does not enter the dataset hash.                                           |
| `Task<I, O>`              | `(input, ctx) => output` or a promise of output. Call the path that production uses.                                                    |
| `Scorer<I, O, E>`         | Unique `name`, `version`, and `score(args)`. Accept every possible task output. Change `version` when scoring logic changes.            |
| `ScoreArgs<I, O, E>`      | `evalCase`, `output`, `ctx`, and `spans` (core supplies the list; direct calls may omit it). Treat the shared task output as read-only. |
| `ScoreValue`              | `value` in `[0, 1]` (any finite number for a set check), boolean `pass`, optional `reason` and JSON `data` (both absent by default).    |

| `EvalCase<I, E>` field | Default  | Meaning                                                                          |
| ---------------------- | -------- | -------------------------------------------------------------------------------- |
| `id`, `input`          | Required | Unique nonempty id and case input.                                               |
| `expected`             | Absent   | Reference data for scorers.                                                      |
| `tags`                 | Absent   | Strings selected with `tag()`.                                                   |
| `metadata`             | Absent   | `Metadata`: string keys with string, finite number, or boolean values.           |
| `skip`                 | Absent   | Nonempty reason. Do not start the case.                                          |
| `xfail`                | Absent   | Nonempty reason. A decided fail becomes `xfail`; a decided pass becomes `xpass`. |

Core captures case IDs, marks, task, and scorer and check lists at registration (suite declaration for adapters). It copies plain objects and ordinary arrays in case input for each definition-form trial. Instances and array subclasses stay shared. Check the [registration and evidence rules](https://github.com/evalmany/evalmany/blob/main/spec/scenarios.md#case-registration) before using mutable inputs.

#### `TrialPolicy`

| Field          | Default | Meaning                                                                                        |
| -------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `trials`       | `1`     | Maximum counted trials, an integer of at least 1.                                              |
| `verdict`      | `'all'` | `Verdict`: `'all'`, `'majority'` (more than half), or `{ atLeast: n }` (`1` through `trials`). |
| `earlyStop`    | `true`  | Stop when remaining trials cannot change the verdict.                                          |
| `errorRetries` | `0`     | Nonnegative integer; extra trials after `error`, which does not count toward `trials`.         |

`undefined` and `null` policy fields use defaults. Set `earlyStop: false` for fixed trial counts, including when comparing trial rates. Guard stops can still shorten a run.

### Audio model ports

Wrap an app's function with `fromTranscriptionFunction(id, transcribe)` or `fromAudioEmbeddingFunction(id, embed)`. The `id` is required and nonblank. Both functions can be synchronous or asynchronous and receive an optional abort signal.

- `TranscriptionClient` takes one `Pcm16` clip. `TranscriptionReply` has `text`, optional `SpeechSegment` intervals relative to the clip, and optional `usage`.
- `AudioEmbeddingClient` takes a list of `Pcm16` clips. `AudioEmbeddingReply` has one vector per clip in input order and optional `usage`.
- `Pcm16` holds `pcm`, `sampleRateHz`, and `channels`. Use single-speaker clips. See the [audio port contract](https://github.com/evalmany/evalmany/blob/main/spec/model-clients.md#audio-model-ports) for formats and timing rules.

### Running and options

`runEval(definition, options?)` returns `Promise<RunResult>` after cases, checks and reporters finish. Each case's trials run in sequence.

| Option           | Default   | Meaning                                                                                                                                       |
| ---------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `concurrency`    | `1`       | Concurrent cases, an integer of at least 1 or `Infinity`. `RunOptions` adds this to `StartRunOptions`.                                        |
| `trialTimeoutMs` | `120000`  | Per-trial deadline (`1`–`2147483647` ms). A timeout is an `error`.                                                                            |
| `runTimeoutMs`   | Off       | Case-execution deadline (`1`–`2147483647` ms); stops running and new work, not checks or reporter closing.                                    |
| `maxErrors`      | Off       | Positive integer limit on error trials including retries; stops running and new work.                                                         |
| `tokenBudget`    | Off       | Positive integer limit on input plus output tokens reported through `addUsage`. Running trials can finish and overshoot it.                   |
| `reporters`      | None      | Array of `Reporter` values. Core writes no file by default.                                                                                   |
| `redact`         | Off       | [Replace evidence](#redact-recorded-evidence) before delivery.                                                                                |
| `filter`         | All cases | Synchronous `CasePredicate`. Nonmatching cases skip. In the test form, case input is `undefined`.                                             |
| `sample`         | Off       | `SampleOptions`: `{ cases, seed }` selects cases by tag set before `filter`. `cases` is a positive safe integer; `seed` is a nonempty string. |
| `signal`         | Unset     | An `AbortSignal` (such as `controller.signal`) to cancel the run.                                                                             |
| `labels`         | `{}`      | Run labels, with string values.                                                                                                               |
| `config`         | Unset     | [Settings under test](#the-config-of-a-run), recorded with a hash.                                                                            |
| `partialChecks`  | `'skip'`  | `'skip'` or `'fail'` for incomplete checks.                                                                                                   |

- `undefined` and `null` mean unset. See [option reading order](https://github.com/evalmany/evalmany/blob/main/spec/scenarios.md#option-reading-order) if supplying getters.
- `filter` must not return a promise. If it throws, `runEval` stops dispatch, aborts active trials, closes the run and rethrows. With `startRun`, that throw does not prevent later `runCase` calls.
- A case left out by [`sample`](https://github.com/evalmany/evalmany/blob/main/spec/sampling.md) has no events or result and does not enter checks. Core does not read the environment to select a sample.
- `stoppedBy` is `tokenBudget`, `runTimeout`, `maxErrors`, `signal`, or `error`, and appears when the cause cut or prevented work. Settled work keeps its result. Returning in response to a trial deadline still records a timeout, without scores.
- Deadlines use `performance.now()`. Keep the clock advancing in tests. The [guard contract](https://github.com/evalmany/evalmany/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters) defines cutoff order and exact-deadline behavior.

#### Redact recorded evidence

`redact: omitPassingOutputs()` replaces passing task outputs in recorded `run` attachments. `omitPassingOutputs({ maxChars })` also clips other task outputs; `maxChars` takes a nonnegative safe integer and defaults to no cap.

A custom `Redact` synchronously returns a replacement `RedactionRecord`. Tasks, scorers, checks and returned case results use original evidence. Reporters and core runner diagnostics use the replacement. A failed hook substitutes a safe marker and sets `summary.error` without changing verdicts. Native runner assertion diffs are outside this hook. See the [record fields and limits](https://github.com/evalmany/evalmany/blob/main/spec/redaction.md).

#### The config of a run

`config` records settings; it does not apply them. Give a JSON object without secrets. Core snapshots it at run launch, or at suite declaration, and records `RunStarted.config` and `configHash`. [`evalmany report`](https://github.com/evalmany/evalmany/blob/main/packages/cli/README.md#report) groups by `model,prompt` by default. Use `--by config` to group by the hash. See [config values](https://github.com/evalmany/evalmany/blob/main/spec/values.md#values-that-are-not-json).

#### Compare configs

`forConfigs(configs, run)` calls `run(config, { labels })` once per entry, after checking and copying the distinct string-valued label maps. Both arguments are required; use a nonempty array. It returns callback results in input order without waiting for promises or setting trial policy.

Pass the callback's options to `describeEval` or `runEval`. Use `report --by style` to show values of a `style` label in separate series. To compare different values, pass a history per config and use `compare --by=` to pair by eval name. See [config comparisons](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md#config-comparisons).

### Outcomes

| Subject        | Outcomes                                                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `TrialOutcome` | `pass` when all scores pass, `fail` for a failed score or ordinary uncaught exception, `error` for infrastructure, timeout, abort, or misuse. |
| `CaseOutcome`  | `pass` or `fail` when the trial policy decides, `error` or `skip` when it cannot decide, plus `xfail` and `xpass` for marked verdicts.        |
| `CheckOutcome` | `pass`, `fail`, `error`, or `skip`. See [Set checks](#set-checks).                                                                            |

`RunSummary.ok` is false for a failed or errored case or check, a stop flag, no case verdicts, a partial check caused by a covered runtime skip or missing required trial observations, or a run-level error. Fewer counted trials in a decided case do not by themselves make the run non-OK; a trial-rate or mean check can require those observations. Reporter errors are separate.

#### When a case stops

A decided verdict survives later errors, stops, and `ctx.skip()`. A refused runner feature or cumulative usage overflow can still end it in `error`. For a case with no verdict:

| Cause                                                                 | Outcome                                                                                                                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Errors exceed `errorRetries`                                          | `error` with the last trial error, even if a guard also fired.                                                            |
| `runTimeoutMs`, `maxErrors`, or `tokenBudget` prevents a needed trial | `skip` with the stop reason.                                                                                              |
| Caller cancels the run or the individual `runCase`                    | `error`: `run aborted before the verdict` or `case aborted before the verdict`. Case-only abort does not set `stoppedBy`. |
| `finish()` closes the run                                             | `error` returned to the case caller; no case result enters the history after finish.                                      |
| `ctx.skip(reason)`                                                    | `skip` with the supplied reason, unless a usage overflow takes precedence.                                                |

An abort or finish reason includes the last trial error only if the last recorded trial errored. A skipped trial has no `TrialCompleted`; accepted usage and earlier counts still count. See [guard precedence](https://github.com/evalmany/evalmany/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters).

#### Results

| Type                               | Fields                                                                                                                              |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `RunResult`                        | `runId`, `evalName`, `datasetId`, `datasetHash`, ordered `cases` and `checks`, `summary`, and `reporterErrors`.                     |
| `RunSummary`                       | Outcome counts, `ok`, `durationMs`, `usage`, optional `usageBy`, `stoppedBy`, and `error`.                                          |
| `CaseResult`                       | `caseId`, tags, outcome, trials, pass, failure and error counts, optional reason and input hash.                                    |
| `TrialResult`                      | Trial number, outcome, scores, duration, attachments, optional usage, `usageBy`, spans, metrics, trace id, error, and `errorClass`. |
| `CheckResult`                      | Name, outcome, optional value, reason, data and `errorClass`.                                                                       |
| `Attachment`, `Score`, `ErrorInfo` | Attachment name and value; `ScoreValue` plus scorer name and version; error name and message plus optional stack and cause.         |

Core snapshots accepted score and check data and keeps object property order. An unreadable result is misuse; a scorer's own ordinary `TypeError` is `fail`. Treat completed results as read-only. A recorded `Score` is sealed; the scorer's `ScoreValue` stays mutable.

#### Errors

`infrastructureError(message, { cause }?)` brands an outage (default: no cause). `isInfrastructureError(value)` checks the brand and known network, timeout and HTTP error shapes, including bounded causes. See the [error classifier](https://github.com/evalmany/evalmany/blob/main/spec/errors.md#error-classification).

`TrialResult.errorClass` and `CheckResult.errorClass` record `infrastructure` or `misuse` when classified. Ordinary failures and older histories stay unclassified. The CLI does not infer a class from error text.

### Set checks

| Builder         | Options and defaults                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rate(options)` | `RateOptions`: required `name`; `where` defaults to all non-skipped cases; `over` defaults to `'cases'` (passing decided cases); use `'trials'` for counted trials. |
| `mean(options)` | `MeanOptions`: required `name` and `scorer`; `where` defaults to all non-skipped cases.                                                                             |
| `tag(name)`     | `CasePredicate` for the given tag; pass as `where`.                                                                                                                 |

For `rate` and `mean`, an omitted or `undefined` `where` uses default coverage; `null` is invalid.

Call `.atLeast(threshold)` with a number in `[0, 1]` on either builder. For a rate comparison, use `.notWorseThan({ passes, n })` with integer baseline counts (`0 <= passes <= n`, `n >= 1`); the check fails when the entire 95% Newcombe interval is below zero. Both interval rules assume independent observations.

When evaluated, an absolute rate check records `passes`, `n`, `low`, `high`, and `threshold` in `CheckResult.data`. A baseline check records `passes`, `n`, `baseline` (`passes`, `n`), and `change` (`difference`, `low`, `high`).

A trial-rate or mean check needs fixed trials: use `earlyStop: false` with more than one trial. A mean uses only counted trials in covered, decided cases and errors when a counted trial has no matching scorer score. It does not substitute zero for a missing score. See [mean tolerance and returned data](https://github.com/evalmany/evalmany/blob/main/spec/usage-and-rates.md#mean-score-check).

A custom `SetCheck` has a unique `name`, synchronous `evaluate(results)`, and optional synchronous `where(evalCase)` (default all non-skipped cases). Core handles coverage before calling `evaluate`, in this order:

| Situation                                                                 | Check outcome                                                                                    |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| No cases match, excluding declaration `skip` marks                        | `error` (misuse).                                                                                |
| A covered case has no result or skipped at run time                       | Partial: `skip` or `fail` per `partialChecks`.                                                   |
| A covered case errored                                                    | `error`.                                                                                         |
| All covered cases are `xfail` or `xpass`                                  | `skip`, not partial.                                                                             |
| A covered, decided case has too few trials for a trial-rate or mean check | Partial. Missing trial observations keep the run non-OK, including under other partial coverage. |

A mean with no counted trials is `error` even if the table would skip it. Otherwise, evaluators get covered `pass` and `fail` cases. A throwing `where` or invalid result is `error`; `evaluate` exceptions follow [standard classification](#errors). Set checks use results from the same process; run their test last. See [rates and coverage](https://github.com/evalmany/evalmany/blob/main/spec/usage-and-rates.md#rates).

### `TrialContext`

| Member                | Use                                                                                 |
| --------------------- | ----------------------------------------------------------------------------------- |
| `caseId`, `trial`     | Case id and one-based trial number, including errors.                               |
| `signal`              | Aborts on timeout, cancellation or trial end. Pass it to work that waits.           |
| `traceId`             | Optional string, unset initially. Non-string assignments are misuse.                |
| `attach(name, value)` | Snapshots JSON evidence (`undefined` becomes `null`). `run` is reserved for core.   |
| `log(message, data?)` | Records a bounded message with optional JSON data; omit or pass `null` for no data. |
| `span(span)`, `spans` | Record and read finished operations in record order.                                |
| `addUsage(usage)`     | Add nonnegative finite token counts and USD cost. Counts round to whole numbers.    |
| `metric(name, value)` | Record a finite number under a string name. The last value wins.                    |
| `skip(reason)`        | Ends the trial with a string reason. See [When a case stops](#when-a-case-stops).   |

Calls and assignments after trial end do nothing, except `skip` still throws. Misuse does not discard evidence already recorded. Logs are `evalmany.log.v1` attachments: up to 8 KiB per entry, 1,000 entries and 256 KiB per trial. See the [log contract](https://github.com/evalmany/evalmany/blob/main/spec/trial-logs.md) for ordering and timing.

- `TokenUsage` takes `inputTokens`, `outputTokens`, `cachedInputTokens`, `reasoningTokens`, and `cost` (all optional). `UsageInput` also accepts AI SDK details (`inputTokenDetails.cacheReadTokens`, `outputTokenDetails.reasoningTokens`); flat counts take precedence. `UsageBy` contains optional `task` and `scorers` totals.
- An empty usage record adds nothing. An explicit zero-token contribution can change known details to unknown. An overflowing addition does not alter prior totals. A trial-to-run overflow ends the case in `error` and stops the run. See the [usage contract](https://github.com/evalmany/evalmany/blob/main/spec/usage-and-rates.md#usage-and-cost).
- `withUsage(task, usage)` wraps a task without changing its output. `usage(output)` must synchronously return `UsageInput`.

#### Unit tests of a scorer

`trialContext(options?)` from `@evalmany/core/testing` makes a `TestTrialContext` without a run. It validates records, tracks `attachments`, `usage` and `metrics`, and throws on `skip`.

| `TrialContextOptions` | Default                      |
| --------------------- | ---------------------------- |
| `caseId`              | `'case'`                     |
| `trial`               | `1`                          |
| `signal`              | A signal that does not abort |

### Streaming

`fromStream(stream, collect)` builds a task from `(input, ctx) => AsyncIterable`. Both callbacks are required. The task collects chunks in order, records `firstChunkMs` on the first chunk, and calls `collect(chunks)` on clean completion. Abort prevents collection of a late reply; core calls the iterator's `return()` if present, without waiting for it. Invalid sources are misuse. See the [streaming contract](https://github.com/evalmany/evalmany/blob/main/spec/streams.md).

### Agent spans

`ctx.span` snapshots a finished `Span`: `name`, `spanId`, `status` (`ok` or `error`), JSON `attributes` (`SpanAttributes`), and optional `parentSpanId`, `start`, and `end`. Record parents first. IDs have 1–64 code points and are unique within the trial. Optional times are trial-relative milliseconds. Limits: 1,000 spans and 1,048,576 compact UTF-8 bytes per trial. See [span validation](https://github.com/evalmany/evalmany/blob/main/spec/agent-spans.md). Redact captured messages, arguments and results before sending them to a judge.

- `toolCallsOf(spans)` projects `execute_tool` spans in record order to `ToolCall`. `hasArguments` and `hasResult` distinguish missing values from explicit JSON `null`.
- `modelCallsOf(spans)` projects `chat` and `generate_content` spans to `ModelCall` in record order. Spans do not add usage.
- `await spansOfAiSdk(result)` from `@evalmany/core/ai-sdk` converts AI SDK v6 or v7 `generateText` results or consumed `streamText` results. Record each span with `ctx.span`. It removes cumulative message history from recognized v6 results, not repeated messages from step-local results. No AI SDK dependency is required.

#### OpenTelemetry import

`spansOf(readableSpans, options?)` from `@evalmany/core/otel` imports finished OpenTelemetry SDK 2.x spans from one trace. The `ReadableSpan` and `SpanContext` interfaces are structural; no SDK dependency or global provider is needed.

| `SpansOfOptions` | Default | Meaning                                                   |
| ---------------- | ------- | --------------------------------------------------------- |
| `origin`         | Omitted | Trial origin in finite, nonnegative epoch milliseconds.   |
| `originNs`       | Omitted | Trial origin in nonnegative epoch nanoseconds (`bigint`). |

Provide at most one origin, no later than the earliest span start. Without an origin, the converter omits times. Parents precede children; uncollected parents are detached. See [import ordering and attribute decoding](https://github.com/evalmany/evalmany/blob/main/spec/agent-spans.md#opentelemetry-imports).

### Model port

| Export                             | Contract                                                                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `ModelClient`                      | `id` (use `<provider>:<model>`) and `generate(request, signal?) => Promise<ModelReply>`.                                         |
| `ModelMessage`                     | `role` (`system`, `user`, or `assistant`) and string `content`.                                                                  |
| `ModelRequest`                     | Required `messages`; `jsonSchema` (`name`, `schema`), `temperature`, and `maxOutputTokens` default to unset.                     |
| `ModelReply`                       | Required `text`, reported `model`; `json` and `usage` default to unset.                                                          |
| `fromFunction(id, generate)`       | Wrap a sync or async callback as a `ModelClient`. Both arguments required.                                                       |
| `DecisionClient`                   | `id` and `decide(request, signal?) => Promise<DecisionReply>`.                                                                   |
| `DecisionRequest`                  | JSON `state` (`JsonValue`) and named `DecisionQuestion` entries (`yesNo`, `score` with `levels`, or `choice` with `options`).    |
| `DecisionReply`                    | Reported `model`, named `DecisionAnswer` entries (probabilities and optional confidence for score and choice), optional `usage`. |
| `fromDecisionFunction(id, decide)` | Wrap a sync or async callback as a `DecisionClient`. Both arguments required.                                                    |

Return finished replies or report infrastructure errors. See the [client](https://github.com/evalmany/evalmany/blob/main/spec/model-clients.md) and [decision](https://github.com/evalmany/evalmany/blob/main/spec/decisions.md) contracts.

### Events and reporters

Each run emits `RunStarted`, case and trial events (`CaseStarted`, `TrialStarted`, `TrialCompleted`, `AttachmentAdded`, `CaseCompleted`), `CheckCompleted`, and finally `RunCompleted`. Each `EvalmanyEvent` includes `schemaVersion` (`SCHEMA_VERSION = 1`), `runId`, and ISO-8601 `time` from a monotonic clock. Concurrent cases can interleave. See the [event schema](https://github.com/evalmany/evalmany/blob/main/spec/schemas/events.schema.json) for payloads.

`CaseCompleted` records nonempty tags if the case did not emit `CaseStarted`, with or without sampling.

A `Reporter` provides `onEvent(event, signal?)` and optional callable `close()`. Each reporter gets ordered, detached evidence and its own drain deadline. An event error stops delivery to that reporter, but `close()` still runs unless its queue timed out. Only the first error per reporter enters `reporterErrors`; case outcomes do not change. Synchronous callbacks can block the event loop while deadlines advance. See [drain rules](https://github.com/evalmany/evalmany/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters).

| Export                      | Defaults and use                                                                                                                                                                                      |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `consoleReporter(options?)` | `ConsoleReporterOptions`: `write` defaults to `console.log`, `verbose` to `false`. Verbose includes passing cases and bounded logs.                                                                   |
| `jsonlSink(sink)`           | A `LineSink` provides `write(line)` and optional `close()`. Delivers one JSON line per event; does not keep separate per-run state. Use a sink per run unless it supports sharing and repeated close. |

### Node files

Use `@evalmany/core/node` for these APIs. `RunFileOptions` requires exactly one of `dir` or `path`, a nonempty string. `dir` creates `<slug>.<run id>.<extension>`; `path` writes to that exact path, which must not exist. Missing parent directories are created.

| Export                                        | Use                                                                                                                        |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `jsonlFile(options)`                          | Writes events as they arrive, one JSON Lines file per run. A drain timeout can leave an incomplete file.                   |
| `junitFile(options)`                          | Writes one JUnit XML file when a run completes.                                                                            |
| `runFilePath(options, reporter, extension)`   | Validates options and returns a path function taking `{ evalName, runId }`; does not create files. All arguments required. |
| `runFileOpener(options, reporter, extension)` | Returns an exclusive file opener taking the same run fields. All arguments required.                                       |
| `withDefaultReporters(options)`               | Fills an absent, `undefined`, or `null` `reporters` with `jsonlFile({ dir: 'eval-results' })`. An empty array stays empty. |

See [file names, delivery and cleanup](https://github.com/evalmany/evalmany/blob/main/spec/run-files.md).

#### JUnit XML

Pass `reporters: [junitFile({ dir: 'reports' })]` for a CI test report. In an adapter, this replaces the default JSONL reporter; include `jsonlFile` too if you need the full evidence.

The XML includes cases and checks, and can include a run failure even when no case failed. `xfail` is skipped; `xpass` is a pass with a diagnostic. Publishing needs hard links and does not replace an existing file. A failed write leaves no final XML. See [XML encoding and cleanup](https://github.com/evalmany/evalmany/blob/main/spec/reporters.md).

#### Cases from a file

`readCases(path)` synchronously reads one UTF-8 `.jsonl` or `.csv` file. JSON Lines requires `id` and `input`; CSV also uses those required columns, with optional `expected` and semicolon-separated `tags`. Other CSV columns become string metadata. For YAML and other formats, see [@evalmany/cases](https://github.com/evalmany/evalmany/blob/main/packages/cases/README.md).

Input and expected values are `unknown` unless you assert types with type arguments. No runtime type check follows those assertions. A bad row reports its path and physical line; an unreadable file keeps the system error as cause. See the [case file rules](https://github.com/evalmany/evalmany/blob/main/spec/cases.md#cases-from-a-file).

#### Cases from rows

`casesFromRows(rows, options)` validates an array without reading a file. It returns cases in row order, copies marks, and leaves `input` and `expected` shared. `null` optional fields count as absent. Known row arrays infer types; unknown inputs stay `unknown` unless you assert them.

| `CaseRowsOptions` | Default  | Meaning                                                                       |
| ----------------- | -------- | ----------------------------------------------------------------------------- |
| `source`          | Required | Nonempty name of the row source, used in errors.                              |
| `lines`           | Unset    | One positive integer per row. Without it, errors give a one-based row number. |

See [row validation](https://github.com/evalmany/evalmany/blob/main/spec/cases.md#cases-from-rows).

#### Reading JSON Lines files

`readRuns(paths, options?)` yields `FileRuns` asynchronously, one per file. Paths can name files or directories; a missing path throws on iteration. `FileRuns` includes `file`, `runs`, `problems` (`ReadProblem` reason and optional line), and optional `status` (`unreadable`, `empty`, `unusable`).

| `ReadRunsOptions`        | Default | Meaning                                                                                                          |
| ------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `check`                  | Unset   | Synchronous `(event) => reason` or `null`/`undefined` to keep the event. Sees non-attachment events only.        |
| `attachments`            | None    | Names whose attachment values should be kept, such as `['run']`.                                                 |
| `runIds`                 | All     | Include these IDs; `[]` selects none. Unselected IDs are omitted before event field checks.                      |
| `attachmentNamesForCase` | Unset   | Include headers without values for this case id, except explicitly requested attachment names keep their values. |

`ReadRun` has `runId`, raw `events`, `attachments`, and `complete`. The reader checks `ReadEvent` envelopes and required field presence, not payload types. `complete` indicates a `RunCompleted` tag, not a valid summary. Narrow payload fields before consuming them. See the [reader contract](https://github.com/evalmany/evalmany/blob/main/spec/run-files.md).

### Statistics

| Export                                            | Use                                                                                                                  |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `wilson(passes, n)`                               | 95% Wilson `Interval` (`low`, `high`); `n = 0` gives `[0, 1]`.                                                       |
| `rateDifference(a, b)`                            | 95% Newcombe `RateDifference` for independent `Rate` counts (`passes`, `n > 0`), with `difference = a - b` on rates. |
| `passRates(results)`                              | Case and trial rates for decided `pass` and `fail` cases only.                                                       |
| `passAtK(passes, n, k)`, `passHatK(passes, n, k)` | Chance of at least one pass or all passes in `k` trials sampled without replacement.                                 |

Use whole counts with `0 <= passes <= n` and `1 <= k <= n` where applicable. Do not estimate pass at K or pass-hat K from an early-stopped multi-trial sample. See the [rates contract](https://github.com/evalmany/evalmany/blob/main/spec/usage-and-rates.md#rates).

### JSON values

Use strings, finite numbers, booleans, plain objects, arrays, and `null`. Recorded JSON can also use `toJSON` (for example `Date`); canonical hashing has stricter rules. Dataset and config hashes reject lone surrogates; attachments and score data keep them. The JSON Lines depth limit is 500 containers including the event envelope. See [per-field limits](https://github.com/evalmany/evalmany/blob/main/spec/values.md#values-that-are-not-json).

### Utilities

Import these from `@evalmany/core/util`:

| Export                             | Use                                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| `canonicalJson(value)`             | Canonical JSON with UTF-16 key order and ECMAScript number formatting. Rejects non-JSON values. |
| `sha256Hex(text)`                  | Resolves to lowercase SHA-256 hex of UTF-8 text; rejects lone surrogates.                       |
| `trimText(text)`                   | Trim ECMAScript whitespace.                                                                     |
| `describeValue(value)`             | Total JSON-like description, capped at 200 characters.                                          |
| `errorMessage(value)`              | String message if present, else `describeValue(value)`.                                         |
| `misuseError(message, { cause }?)` | Brand a `TypeError` as misuse; cause defaults to absent.                                        |
| `isPlainObject(value)`             | Recognize plain objects, including null-prototype and cross-realm equivalents.                  |
| `scoreInterval(rate, n)`           | 95% score interval for an effective sample size `n > 0`, including nonintegers.                 |

`@evalmany/core/internal` and `/internal/node` have no compatibility guarantee. The Node entry's `discoverJsonlFiles(paths, onEmptyDirectory?)` shares history and trace discovery; its optional callback sees empty directories before real-path deduplication.

`relative(from, to)` on the Node entry returns `node:path`'s relative path. On Windows, if that path starts with a parent segment, it expands 8.3 aliases before computing the path again.

## Runner adapters

Use `@evalmany/core/adapter` to map a runner's tests to eval cases. Declare cases in order; put `set checks` last. Disable runner retries and timeouts for evals. Stock adapters write `eval-results/` unless you supply reporters; `reporters: []` disables recording.

| Export                                                                                                   | Use                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `startRun(definition, options?)`                                                                         | Begin a low-level `Run` with `id` and selected `cases` in dataset order. `runCase(case, { signal }?)` resolves by registered id and can run each case once. `finish()` is idempotent.          |
| `createSuite(definition, options = {}, caller = createSuite, policyDefaults?)`                           | Validate and register a definition-form suite.                                                                                                                                                 |
| `createTestSuite(name, options, declare, caller = createTestSuite, policyDefaults?, concurrentRefusal?)` | Register test-form cases by calling `declare(it)`.                                                                                                                                             |
| `bindSuiteDefaults(defaults, declareSuite, prepareOptions, concurrentRefusal?)`                          | Bind both suite forms to an adapter and shared policy. Call-site fields override it. The optional refusal is a reason for rejecting test-form concurrency.                                     |
| `createSuiteScopes()`                                                                                    | Make a file-to-`SuiteScope` lookup per collecting context. Pass `undefined` for a shared fileless scope.                                                                                       |
| `SelectorNames`                                                                                          | `add(name, identity)` tracks test selectors, using `undefined` for non-case tests. `get(name)` returns `SelectedTests` (`identity`, `count`); shared names no longer uniquely identify a case. |

Suite factories validate at declaration and start at the first test. `caller` locates failures at the app's declaration; default policy is [TrialPolicy](#trialpolicy). `SuiteOptions` reuses [run options](#running-and-options) without `signal`, with `name` defaulting to the eval name and `concurrency` defaulting to `1`. Test-form `EvalOptions` replaces `concurrency` with `concurrent` (default `false`) and takes `task` (required), trial policy fields, and `checks` (default none).

### The test form

`EvalIt` declares `it(name, body)`, optional [case marks](#definitions) (`CaseMarks`), `only`, `skip`, and `for(rows)`. Expanded names become case IDs. A body (`EvalTestBody`) receives `EvalTestContext` with the trial context, `run(input)`, and `score(scorer, output, expected?)`. The expected value defaults to absent. Await both promises; `run` starts the task when called. `score` takes the scorer's output type, which can differ from the task output.

Scores are recorded in call order, not completion order. The implicit `assert` score comes last. A refused matcher operation is misuse even if caught. See the [test-form contract](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md).

### Suites

- Use `suite.testsFor(scope)` to get `SuiteTest`s. Call `select(names, testTarget?)` before dispatch if selection is known; the optional callback supplies runner selectors. Schedule cases together only if `suite.concurrent` (default `false`); wait for them before `setChecks`.
- At registration, map `SuiteTest.mode` to the runner's native `only` or `skip`. An absent mode registers an ordinary test.
- `await test.run(signal?, hooks?)` returns a `TestReport`. Both options default to unset. Concurrent calls of the same test join its execution; later calls replay the report. Map `fail` and `error` to runner failures, `skip` and `xfail` to skipped tests, and `xpass` to pass with a warning.
- `TrialHooks` can supply `withinTrial(matcher, body)` and `afterTrial()`; by default the body runs directly. `createTrialHooks({ expect, withinTrial, refused, snapshotCount })` takes required runner state methods in `expect`. Hooks are optional; snapshot count defaults to runner state. `afterTrial` can return a `RefusedFeature` (`expect.soft`, `expect.assertions`, `snapshot`). A hook failure ends the case without retry, unless the trial already ended on a timeout or abort.
- `createEvalMatchers()` from `/node` returns `toPass` and `withinTrial` for a `MatcherContext`. Use one per adapter copy so timed-out and concurrent trials stay separate.

Call `close()` in an unbounded after-tests hook. It blocks new work, aborts active trials and waits for an initialized run's reporters. Closing alone does not set a signal stop flag. If a runner signal cut a trial and closing prevents recording the case result, the run records `signal`. `Run.finish()` instead stops admitting evidence and disarms the run deadline without canceling active trials.

`close()` rejects on reporter errors, guarded or verdictless runs, missing failure reports (including look-ahead failures), partial checks caused by covered runtime skips or missing counted trials, and a token budget with no usage. A check over only `xfail` or `xpass` is not partial. See the [adapter lifecycle](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md#adapter-reports).
