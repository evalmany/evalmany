# Scenario files

`fixtures/scenarios/` contains scripted runs. Both implementations build an eval from each JSON file and compare the result with its `expected` block (`packages/core/test/scenarios.test.ts`, `python/core/tests/test_scenarios.py`).

## Case registration

- `fixtures/registered-case.json` pins started-run case identity.
- `runCase` / `run_case` resolves the supplied ID to the registered dataset row.
- Replacement input, expected answers and marks are ignored; equal-by-value copies remain usable.
- Registration captures the ordered IDs and declared marks before hashing.
- A suite registers at declaration; runner selection, `filter` and `where` still run at their usual boundaries.
- Dispatch, results and coverage use the registered rows despite later edits to the caller's list or marks.
- The `membership` rows pin edits before and after execution without changing task-input sharing.
- Both languages validate the original case shape and keep the validated marks from the same read.
- Registration does not rerun a Python dataset or definition's constructor.
- Python requires built-in strings for dataset and case IDs, tag elements, metadata keys and skip and xfail reasons.
- Tags use a built-in list or tuple.
- Metadata accepts mappings whose values are built-in strings, finite numbers or booleans.
- Registration refuses subclasses of those built-in types instead of converting them.
- Changing a callback view cannot change another callback's captured fields or the results keyed by the registered ID.

## Task, scorer and check capture

- Both languages capture and validate the task and the ordered scorer and set-check lists at launch, or at declaration for a definition suite.
- Python passes `(input, ctx)` when the task signature accepts both arguments. If Python cannot inspect the signature, it passes only `input`.
- Lazy suite launch uses this plan, not later edits to the definition or its lists.
- Registration keeps the scorer and check objects themselves.
- The `execution` rows in `fixtures/registered-case.json` pin the case and check outcomes after separate edits.
- Python definition suites hash the declaration at collection.
- Each run hashes the registered payloads again when it starts and records that digest.

## Scorer evidence isolation

Each definition-form scorer receives the task's output.

- Assigning a different output within one scorer does not change the output that another scorer receives.
- In TypeScript each call has its own shallow argument record; nested application values are still shared.
- `fixtures/immutable-evidence.json` pins the task attachment and both scorer verdicts.

`fixtures/input-isolation.json` separately pins definition-form trial input copies: after a task mutates copied containers and returns, throws, or leaves a cycle, the next trial receives fresh containers.

- TypeScript copies plain objects and arrays whose prototype is exactly `Array.prototype`, preserving own property descriptors and copying data values without invoking accessors.
- Python copies exact built-in `dict`, `list`, and `tuple` values.
- Everything else is shared by reference and is not traversed: a task that mutates a shared value changes the dataset and what later trials see.
- The scorer receives the copy used by its own trial.

## Scenario fields

- `description`: what the scenario pins.
- `dataset`: `cases` and optional `id`. Without an id, the dataset takes the eval name, which is the filename without `.json`. A case has the dataset fields and a `script`; the harness removes `script` before building the dataset. Null optional fields and empty tags or metadata follow the [hash rules](hashes.md). Use `expected: null` only for a case that cannot fail: the `equals` reason prints it differently in each language.
- `policy` (optional): `trials` (default 1), `verdict` (`"all"`, `"majority"` or `{ "atLeast": n }`; default `"all"`), `earlyStop` (default `true`) and `errorRetries` (default 0). The harness passes them to the definition.
  A failing case whose early stop ended it before `trials` counted trials adds `; earlyStop ended the case` after the required-pass count. An error, skip or guard with `earlyStop: false` does not claim that cause.
- `options` (optional): `tokenBudget`, `partialChecks` (`"skip"` or `"fail"`), `filterTag` (only the cases with this tag run; the others are filtered out), `config` (a JSON object, which the harness gives to the run as its `config` option), `concurrency` (an integer of 1 or more, the `concurrency` option of `runEval` and `run_eval`; default 1) and `labels` (an object of strings, which the harness gives to the run as its `labels` option).
  `runTimeoutMs` (a whole-run case deadline in milliseconds) and `maxErrors` (error trials including retries) are optional too; both default to off. The `run-timeout.json` and `max-errors.json` scenarios pin their reasons, partial checks and `stoppedBy: "runTimeout" | "maxErrors"`. The schema change is additive; `SCHEMA_VERSION` stays 1.
  `trialTimeoutMs` defaults to 120000. `trial-deadline.json` pins late task and scorer settlement, plus `boundary` rows (`elapsedMs`, `outcome`, `scorerCalls`) for a controlled monotonic clock and `testForm` (`blockMs`, `outcome`, `reason`) for a blocking body. Settlement exactly at the deadline is on time; settlement after it is `TimeoutError: trial timed out after <n> ms`, and no scorer starts for that trial (`scorerCalls` is how many times the scorer started: 1 on time, 0 late, and no scorer usage counts). An already-reported run abort wins.
  `returnOnCancellation` pins the same timeout when a task returns in response to the deadline. In TypeScript, a task cannot stop or simulate a cutoff by stopping propagation or dispatching its own event on the public signal.
- `checks` (optional): each one is `rate(name, where=tag(where.tag), over).atLeast(atLeast)`. `where` and `over` (`"cases"` or `"trials"`) are optional.

## Trial counting

Only `pass` and `fail` count toward `trials`.

- Both misuse and infrastructure trial errors can use `errorRetries`.
- Run guards can still prevent retries.
- [The outcome table](../packages/core/README.md#when-a-case-stops) gives precedence when a case stops; [usage refusal](usage-and-rates.md#usage-and-cost) can turn even a decided case into `error`.

## Expected values

The `expected` object defines the values that the harness compares. Omit a field absent from the result.

| Field                                                  | Compared value or default                                                                 |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `datasetId`                                            | Dataset ID in `RunStarted` and the result; defaults to `dataset.id`.                      |
| `policy`                                               | Resolved trial policy in `RunStarted`.                                                    |
| `config`                                               | `RunStarted.config`. Absent, including in the event, when `options.config` is absent.     |
| `configHash`                                           | `RunStarted.configHash`. Absent, including in the event, when `options.config` is absent. |
| `labels`                                               | `RunStarted.labels`; defaults to `{}`.                                                    |
| `datasetHash`                                          | Hash of the dataset.                                                                      |
| `cases`                                                | Case results in dataset order.                                                            |
| `cases[].caseId`                                       | Case ID.                                                                                  |
| `cases[].outcome`                                      | Case outcome.                                                                             |
| `cases[].reason`                                       | Outcome reason, when present.                                                             |
| `cases[].passes`, `cases[].failures`, `cases[].errors` | Trial counts by outcome.                                                                  |
| `cases[].trials`                                       | Number of recorded trials.                                                                |
| `checks`                                               | Set-check results.                                                                        |
| `checks[].name`, `checks[].outcome`                    | Check identity and outcome.                                                               |
| `checks[].value`, `checks[].reason`                    | Check value and reason, when present.                                                     |
| `summary.cases`, `summary.checks`                      | Case and check outcome counts.                                                            |
| `summary.ok`                                           | Run verdict.                                                                              |
| `summary.stoppedBy`, `summary.usage`                   | Stop cause and recorded usage, when present.                                              |
| `peak`                                                 | Most concurrent trials; defaults to 1.                                                    |
| `events`                                               | Event types as strings of words. All strings together form the sequence below.            |

Record `RunStarted` first, then each case's events in dataset order, then `CheckCompleted` and `RunCompleted` in order. Do not pin concurrent interleaving.

## Harness rules

The harness follows these rules, so that the two languages build the same run:

- The eval name is the file name without `.json`. The one scorer is `equals`, version `1`. It passes when the output equals `expected`, and its reason is `expected <expected>, got <output>`. Cases run one at a time, unless `options.concurrency` says more. The task yields once before it acts on its step (TypeScript `await Promise.resolve()`, Python `await asyncio.sleep(0)`), and it counts the trials that run: `peak` is the most that ran at the same time. A scenario that sets no `options.concurrency` therefore pins the default of 1 (`concurrency.json` sets 2 and pins `peak` 2).
- Trial _n_ of a case takes step _n_ of its `script`. A step is a word (`pass`, `fail`, `error`, `throw`, `skip`, `hang`, `block`) or an object with `step` and, optionally, `reason`, `usage` (`inputTokens`, `outputTokens`), `blockMs` and `at`. A word is the object of that word: `"hang"` and `{ "step": "hang" }` are one step. Both harnesses refuse any other step before the run starts: an unknown word, an object with another field or without `step`, or a value that is neither a word nor an object. The task adds usage first, then acts. `hang` waits until the run deadline aborts it; this scenario tests a real timer without asserting elapsed time.
- `pass` returns `right`, and `fail` returns `wrong`. `error` raises an error about infrastructure named `ScriptedError` with the message `scripted error in <case id> trial <n>`: it carries the brand of `infrastructureError` (TypeScript: the property `evalmany` with the value `infrastructure`; Python: a subclass of `InfrastructureError`). `throw` raises a `TypeError` with the message `scripted throw in <case id> trial <n>`, which is not about infrastructure, so the trial fails. `skip` calls `ctx.skip` with the `reason`, default `scripted skip`.
- A `block` step has `blockMs` and optional `at: "task" | "scorer"` (default `"task"`). It busy-waits at that stage, then returns `right`. This tests a starved trial timer without an elapsed-time bound.
- A trial that has no step is a mistake in the scenario. The harness fails the test.
- A step `skip` may follow counted trials. A `ctx.skip` after the counted trials have decided the verdict keeps the verdict, with early stop and without it (`skip-after-verdict.json`). A `ctx.skip` while the verdict is still open ends the case in `skip`.
- Null `tags`, `metadata`, `skip` and `xfail` count as not given (`null-marks.json`). A case with both a `skip` and an `xfail` mark is skipped (`skip-and-filter.json`).
- An abort or a case cut off by `finish()` is tested separately: Python records nothing for a cancelled case, and neither run records a case that ends after `finish()`. `adapter-reports.json` pins their case reasons. Scenarios do not pin scheduler-dependent event interleaving or token-budget overshoot; each language tests bounds instead.

## Guards, late work and late reporters

- Core rechecks the effective deadline and stop state at each user callback dispatch. This includes scorers, queued Python work and the point where Python would await returned work.

### Option reading order

- On direct TypeScript core calls, after checking the option keys, core reads each supported property once before validating any value.
- The shared order is `reporters`, `redact`, `trialTimeoutMs`, `runTimeoutMs`, `maxErrors`, `labels`, `config`, `filter`, `sample`, `signal` (not in suites), `partialChecks`, `tokenBudget`.
- Then core reads `concurrency` for `runEval`, `name` and `concurrency` for `createSuite`, or `task`, `trials`, `verdict`, `earlyStop`, `errorRetries`, `checks`, `name`, `concurrent` for `createTestSuite`.
- Getters that change another option or its contents are unsupported.

### Config and policy capture

- Core serializes config at launch for `runEval` and `startRun`, and at declaration for both forms of suite.
- This snapshot supplies `RunStarted.config` before [redaction](redaction.md) and determines its hash.
- A config hook cannot change the captured budget.
- A definition suite captures its trial policy at declaration.
- Lazy start uses that policy to validate set checks, run trials and report case results.
- TypeScript reads a custom verdict's `atLeast` once. It validates and keeps the same number.

### Late work and deadlines

When Python refuses an awaitable, or a worker result no longer has a waiter, core closes an unstarted native coroutine. It observes completed Tasks and Futures and cancels pending ones on their owner loop, or before a paused loop resumes. Core does not run another kind of awaitable or restart a loop.

`fixtures/test-form-dispatch.json` pins test-body and scorer entry at the effective run deadline. Equality permits entry; a later queued worker, delayed adapter hook or scorer validation step cannot dispatch user work after the cut. Both languages assert entry counts and the original stop cause.

A timer wake does not establish expiry.

- Check the captured monotonic clock and rearm if work is still on time.
- Settlement exactly at the deadline is on time.
- The first cutoff that core observes wins: an abort notification does not recheck a deadline to replace its cause.
- If one clock check finds both deadlines overdue, the earlier deadline wins.
- Python still propagates `CancelledError`; it does not replace a run cut already recorded.
- When a promise settles in the same turn as an abort, core cannot order settlement that has not yet reached its continuation, so an abort observed in that gap can win.
- The `wrappedUsage` rows pin both provider and picker entry, including a task that awaits other work before using its wrapper.

### Guard fixtures

- `fixtures/trial-guard-order.json` pins run guards and trial deadlines at callback dispatch and settlement. If the guard is published before a clock check finds the trial overdue, the guard owns the cut. If dispatch or settlement already observed the timeout, that timeout stays. Work observed to settle on time before the guard keeps its result, even when both events have the same clock reading. The harnesses assert the outcome, error and run-cut count.
- `fixtures/run-deadline.json` pins the whole-run deadline with a controlled clock. The `afterFinish` rows show that finish disarms the run deadline, not the active trial's deadline. In `finishPublication`, a set check is in progress when an active case attaches data and either settles or is cancelled. No late events, usage or stop causes enter the run. Earlier events still drain in order, and an active case's caller gets its own evidence (or cancellation in Python). `cutoffBeforeFinish` pins a run guard that prevents a retry before finish: the caller keeps that cause even if it gets the result later.
- `timerBeforeFinish` pins a run timer that fires immediately before finish. A cut to unsettled work stays in the summary even when the waiter resumes after finish starts. An idle run does not gain a stop cause.
- `fixtures/signal-after-verdict.json` pins a caller abort during trial two after trial one decided a verdict. Cutting unsettled work sets `stoppedBy: "signal"` and makes the run non-OK, even without retries or another case. TypeScript keeps the decided case verdict. Python propagates cancellation and records no interrupted case result.
- `fixtures/abort-origin.json` pins caller cuts on trial one with no retries and concurrency-two suite shutdown. A caller signal that cuts any running trial records `stoppedBy: "signal"`, regardless of the verdict or retry count. Suite `close()` carries a distinct internal cause and adds no signal stop flag. Matching the text of the internal reason is still caller cancellation.
  Giving a case the run's caller signal, or a dependent signal from the same source, does not move cancellation to case scope.
- After `Run.finish()` in TypeScript, the caller signal still reaches active trials, but their later results are not recorded. Core removes the listener once the run is finished and no trial remains. In both languages, `fixtures/suite-close.json` pins `close()` reporting a look-ahead failure when its runner test did not report it, and `requestedCases` pins that overlapping requests share capacity without dropping a requested verdict.
- In TypeScript, suite `close()` prevents fresh task dispatch even when called by a case filter. A serial case whose filter closes the suite fails its runner test without publishing a case result. A reentrant call to the same TypeScript suite test joins its in-flight result, including during lazy hashing.
- `stoppedBy` names a guard only when the guard changed what ran: it cut a trial whose work had not settled, or it kept a case or a trial from starting. A sibling trial whose work settled before the error limit was reached keeps its result and sets no flag. No fixture pins that case, because whether the work settled first depends on the order of the loop steps. Each implementation runs a sweep instead: two cases, `concurrency` 2, `maxErrors` 1; the first passes at once, and the second raises an infrastructure error after _k_ yields of the event loop, for _k_ from 0 to 12. At each _k_, either the first case passed and `stoppedBy` is absent, or it ended in `error` with `AbortError: error limit of 1 reached` and `stoppedBy` is `maxErrors`.
- Every reporter gets its own event evidence. Editing a delivered policy, summary, or other event cannot change a verdict returned to the caller or delivered to another reporter.
- After `RunCompleted`, each reporter has at most the larger of `trialTimeoutMs` and 120 seconds (`floorMs` in `fixtures/reporter-close.json`) to deliver its queued events and close. `runTimeoutMs` does not count. A reporter that misses this deadline gets one error in `reporterErrors`, with the fixture's message and the bound in milliseconds. The other reporters keep their own deadlines. The name of the error is the language's own.
- Each reporter adds at most one entry to `reporterErrors`: its first failure, from an event callback, `close()` or the drain deadline. A later failure of the same reporter, including a failing `close()` after an event error, adds none.
- A Python reporter that cancels its own callback task records one reporter error, even if the callback returns with cancellation still requested. An event failure stops that reporter's events but still permits normal close within its drain deadline. A caller's cancellation propagates instead. The `selfCancellation` rows in `fixtures/reporter-close.json` pin the reporter diagnostics.
- [JSONL delivery](run-files.md) dispatches no queued terminal line after abandonment. An issued write may finish before its owner closes the file.
