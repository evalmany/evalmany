# Scenario files

`fixtures/scenarios/` contains scripted runs. Both implementations build an eval from each JSON file and compare the result with its `expected` block (`packages/core/test/scenarios.test.ts`, `python/core/tests/test_scenarios.py`).

`fixtures/registered-case.json` pins started-run case identity. `runCase` / `run_case` resolves the supplied ID to the registered dataset row. Replacement input, expected answers and marks are ignored; equal-by-value copies remain usable.
Run registration snapshots ordered case membership before hashing. Dispatch, final results and check coverage use that same list; caller removal, append or reorder cannot change it. The fixture's `membership` rows pin these edits before and after execution without changing task-input sharing.

`fixtures/input-isolation.json` separately pins definition-form trial input copies: after a task mutates copied containers and returns, throws, or leaves a cycle, the next trial receives fresh containers. TypeScript copies plain objects and arrays whose prototype is exactly `Array.prototype`, preserving own property descriptors and copying data values without invoking accessors. Python copies exact built-in `dict`, `list`, and `tuple` values. Everything else is shared by reference and is not traversed: a task that mutates a shared value changes the dataset and what later trials see. The scorer receives the copy used by its own trial.

- `description`: what the scenario pins.
- `dataset`: `cases` and optional `id`. Without an id, the dataset takes the eval name, which is the filename without `.json`. A case has the dataset fields and a `script`; the harness removes `script` before building the dataset. Null optional fields and empty tags or metadata follow the [hash rules](hashes.md). Use `expected: null` only for a case that cannot fail: the `equals` reason prints it differently in each language.
- `policy` (optional): `trials` (default 1), `verdict` (`"all"`, `"majority"` or `{ "atLeast": n }`; default `"all"`), `earlyStop` (default `true`) and `errorRetries` (default 0). The harness passes them to the definition.
  A failing case whose early stop ended it before `trials` counted trials adds `; earlyStop ended the case` after the required-pass count. An error, skip or guard with `earlyStop: false` does not claim that cause.
- `options` (optional): `tokenBudget`, `partialChecks` (`"skip"` or `"fail"`), `filterTag` (only the cases with this tag run; the others are filtered out), `config` (a JSON object, which the harness gives to the run as its `config` option), `concurrency` (an integer of 1 or more, the `concurrency` option of `runEval` and `run_eval`; default 1) and `labels` (an object of strings, which the harness gives to the run as its `labels` option).
  `runTimeoutMs` (a whole-run case deadline in milliseconds) and `maxErrors` (error trials including retries) are optional too; both default to off. The `run-timeout.json` and `max-errors.json` scenarios pin their reasons, partial checks and `stoppedBy: "runTimeout" | "maxErrors"`. The schema change is additive; `SCHEMA_VERSION` stays 1.
  `trialTimeoutMs` defaults to 120000. `trial-deadline.json` pins late task and scorer settlement, plus `boundary` rows (`elapsedMs`, `outcome`, `scorerCalls`) for a controlled monotonic clock and `testForm` (`blockMs`, `outcome`, `reason`) for a blocking body. Settlement exactly at the deadline is on time; settlement after it is `TimeoutError: trial timed out after <n> ms`, and no scorer starts for that trial (`scorerCalls` is how many times the scorer started: 1 on time, 0 late, and no scorer usage counts). An already-reported run abort wins.
- `checks` (optional): each one is `rate(name, where=tag(where.tag), over).atLeast(atLeast)`. `where` and `over` (`"cases"` or `"trials"`) are optional.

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
- `pass` returns `right`, and `fail` returns `wrong`. `error` raises an error about infrastructure named `ScriptedError` with the message `scripted error in <case id> trial <n>`: it carries the brand of `infrastructureError` (TypeScript: the property `trialkit` with the value `infrastructure`; Python: a subclass of `InfrastructureError`). `throw` raises a `TypeError` with the message `scripted throw in <case id> trial <n>`, which is not about infrastructure, so the trial fails. `skip` calls `ctx.skip` with the `reason`, default `scripted skip`.
- A `block` step has `blockMs` and optional `at: "task" | "scorer"` (default `"task"`). It busy-waits at that stage, then returns `right`. This tests a starved trial timer without an elapsed-time bound.
- A trial that has no step is a mistake in the scenario. The harness fails the test.
- A step `skip` may follow counted trials. A `ctx.skip` after the counted trials have decided the verdict keeps the verdict, with early stop and without it (`skip-after-verdict.json`). A `ctx.skip` while the verdict is still open ends the case in `skip`.
- Null `tags`, `metadata`, `skip` and `xfail` count as not given (`null-marks.json`). A case with both a `skip` and an `xfail` mark is skipped (`skip-and-filter.json`).
- An abort or a case cut off by `finish()` is tested separately: Python records nothing for a cancelled case, and neither run records a case that ends after `finish()`. `adapter-reports.json` pins their case reasons. Scenarios do not pin scheduler-dependent event interleaving or token-budget overshoot; each language tests bounds instead.

## Guards, late work and late reporters

Core rechecks the effective deadline and stop state at each user callback dispatch, not only when it schedules work. This includes each scorer and queued Python programs and worker callbacks. Python checks both callable invocation and the point where it would await returned work, including an object's async `__call__`. If refused, a native coroutine is closed without executing it; a returned Task or Future is cancelled and its exception observed when done; other awaitables are not awaited. Equality at the deadline remains on time; an earlier stop cause keeps precedence.

`fixtures/test-form-dispatch.json` pins test-body and scorer entry at the effective run deadline. Equality permits entry; a later queued worker, delayed adapter hook or scorer validation step cannot dispatch user work after the cut. Both languages assert entry counts and the original stop cause.

- `fixtures/trial-guard-order.json` pins what a guard (the error limit, the run deadline or the run signal) does to a trial that it aborts. Work that settled before the guard fired keeps its result, with its own error when it failed. Work that had not settled is cut: the trial ends in `error` with the reason of the guard, and the result that comes later is dropped. A row has the `work` (`pass`, `error` or `hang`), the `order` of the events `settle` and `guard`, which happen in one step of the event loop (the trial runner does not resume between them), and the `outcome` and `error` of the trial. Each implementation runs one trial of its own trial runner with work that the test controls.
- `fixtures/run-deadline.json` pins whole-run settlement with a controlled monotonic clock. Core checks the absolute deadline before new work and when work settles, even if the timer cannot run. Settlement exactly at the deadline is on time; later settlement cuts the trial, sets `stoppedBy: "runTimeout"` and starts no scorer or later task. An earlier abort keeps precedence.
- `fixtures/signal-after-verdict.json` pins a caller abort during trial two after trial one decided a verdict. Cutting unsettled work sets `stoppedBy: "signal"` and makes the run non-OK, even without retries or another case. TypeScript keeps the decided case verdict. Python propagates cancellation and records no interrupted case result.
- `fixtures/abort-origin.json` pins caller cuts on trial one with no retries and concurrency-two suite shutdown. A caller signal that cuts any running trial records `stoppedBy: "signal"`, regardless of the verdict or retry count. Suite `close()` carries a distinct internal cause and adds no signal stop flag. Matching the text of the internal reason is still caller cancellation.
- `stoppedBy` names a guard only when the guard changed what ran: it cut a trial whose work had not settled, or it kept a case or a trial from starting. A sibling trial whose work settled before the error limit was reached keeps its result and sets no flag. No fixture pins that case, because whether the work settled first depends on the order of the loop steps. Each implementation runs a sweep instead: two cases, `concurrency` 2, `maxErrors` 1; the first passes at once, and the second raises an infrastructure error after _k_ yields of the event loop, for _k_ from 0 to 12. At each _k_, either the first case passed and `stoppedBy` is absent, or it ended in `error` with `AbortError: error limit of 1 reached` and `stoppedBy` is `maxErrors`.
- `fixtures/reporter-close.json` pins how long a run waits for each reporter after `RunCompleted`: at most the larger of `trialTimeoutMs` and `floorMs` (`runTimeoutMs` does not count). A reporter that has not taken its queued events and closed by then gets one error in `reporterErrors`, with the message of the file and the bound in milliseconds, and the run goes on. The other reporters keep their own bound. The name of the error is the language's own.
