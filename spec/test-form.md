# The test form

The test form is `describeEval` in the runner adapters: each case is a test, and the set checks are one more test. These fixtures pin what a trial of a test body records, what the test of a case reports, and what `close()` raises for a suite. The hashes of a test-form case are in [Hashes](hashes.md).

## pytest ownership and selection

A marked pytest module or class must own at least one case before user deselection.

- A separately marked descendant owns its own cases and cannot satisfy that requirement for an outer scope.
- Python module and class collector subclasses follow the same rules.
- Custom collectors outside an eval, doctests and `unittest.TestCase` tests remain ordinary tests.
- The plugin validates and hashes each visited owner's entire inventory once during collection.
- An invalid case names its native item even if it was not selected.
- An unvisited file is not an empty eval.

Pytest selection changes which tests run, not the cases and marks in the owner's dataset.

- An exact node ID, `-k` and `--lf` keep the same dataset size and hash for that owner.
- The `set checks` test, when present, has its own selectable node ID.

### Collection errors

- An eval with an incomplete inventory does not run, even with `--continue-on-collection-errors`.
- A failed report for an owned collector or a Python test function collected without case metadata makes the inventory incomplete.
- The collection error names the failed collector or the unbound function.
- An ordinary metadata read error names the case and fails collection of its owner.
- By default, pytest runs no tests after a collection error.
- With `--continue-on-collection-errors`, unrelated tests can run.
- A `pytest.exit()` from a metadata read stops pytest with its requested exit code even when that flag is set.

## Native `xfail` in pytest

- A selected pytest test-form case or `set checks` item with a native `xfail` mark reports a setup error before fixtures run.
- A mark added during setup, the call or teardown fails that phase, even if it would otherwise pass or skip.
- Native tracebacks remain intact, and a successful teardown does not repeat an earlier refusal.
- The same rules apply with pytest-xdist.
- Use `eval_case(xfail="reason")` for a known case failure instead.
- Definition suites keep native `xfail` behavior.
- Pytest checks definition suites by collecting file, including a declaration whose tests a node ID did not select.

In a synchronous or asynchronous pytest eval body, `pytest.exit()` stops the session with its requested exit code. `pytest.xfail()` is misuse: use `eval_case(xfail="reason")` instead. `pytest.fail()` fails the trial and `pytest.skip()` skips the case.

The interrupted case remains open with a started trial and no trial or case verdict. `RunCompleted` lists it in `openCaseIds`, with `summary.ok: false` and `summary.stoppedBy: "error"`.

## Python registration

- Python test-form registration checks that the clocks are real, even if they changed after `eval_settings`. It owns the config and its matching hash, and the labels. New sessions use that same identity and check the clocks again at run start.
- `create_eval_suite` appends a sequence of reporters to those of the settings; `None` adds none.

Python retains pytest's native empty-parameter-table policy: the default skips the synthetic case and records no eval if no case runs, unlike TypeScript's empty `it.for` refusal. Set `empty_parameter_set_mark=fail_at_collect` for an empty-table gate; explicit skip marks remain skips.

TypeScript `it.for` inserts a string field unchanged in the case id.

- Other fields use full JSON text in object key order.
- The event writer's omission rules apply: omitted object members are absent and omitted array items become `null`.
- Lone surrogates inside the JSON text are escaped.
- Missing fields, non-finite numbers, cycles, and other values without JSON text fail declaration with the row and field path.
- Pytest keeps its native parameter IDs.

## Shared trial-policy defaults

`withDefaults` in TypeScript and `with_defaults` in Python bind the trial policy to a new pair of runner declaration functions.

- They change no settings outside that pair.
- Only `trials`, `verdict`, `earlyStop` and `errorRetries` (`early_stop` and `error_retries` in Python) can be shared.
- A factory checks its defaults with the same trial-policy validator as a suite.

Each non-null policy field on the test-form call or on the eval definition takes precedence over the matching shared default.

- A missing, `undefined` or `null` field (`None` in Python) keeps the shared default.
- Fields not set anywhere use the built-in defaults.
- At declaration, validate every field of the combined policy, including inherited values supplied through the lower-level suite helpers.
- A suite that requests zero trials is invalid.
- Record a valid policy exactly as for the same policy given directly.
- Binding defaults does not change the eval definition, dataset or config.

## Trial outcomes of the test form

`fixtures/trial-outcomes.json` has `cases`.

- Each row is an eval with one case: `policy` (the fields of the trial policy that the harness gives to `describeEval`; default: one trial), `marks` (for example `{ "xfail": "bug 7" }`) and `trials`, the steps of the body.
- Trial _n_ runs entry _n_ of `trials`, and the last entry repeats.
- The task returns its input, except for an input `{ "throw": m }` (an error named `ScriptedError` with the message `m`), an input `{ "assertion": m }` (an assertion error with the message `m`: an error named `AssertionError` in TypeScript, an `AssertionError` in Python) and an input `{ "infrastructure": m }` (an infrastructure error with the message `m`: `infrastructureError(m)` in TypeScript, `InfrastructureError(m)` in Python).
- A `ScriptedError` and an assertion error are not about infrastructure, so they fail a trial (`error-classes.json`); an infrastructure error ends it in `error`.

A step is one of these:

- `{ "run": x }` awaits `run(x)` and keeps the output. With `"catch": true`, the body catches the error and goes on. With `"await": false`, it never awaits the call. The call still takes `x`; if it is the first `run` call of the case, `x` sets the input hash.
- `{ "assert": m }` throws an assertion error with the message `m`. `{ "throw": m }` throws a `ScriptedError`. `{ "infrastructure": m }` throws an infrastructure error. `{ "skip": r }` calls `ctx.skip(r)`.
- `{ "score": s }` awaits `score(scorer, output)`. The scorer is named `s.name`, has version `1`, and returns `{ value: s.value, pass: s.pass, reason: s.reason }` (`reason` only when `s` has one). Or it throws: a `ScriptedError` with the message `s.throw`, an assertion error with the message `s.assertion`, or an infrastructure error with the message `s.infrastructure`. With `"catch": true`, the body catches what `score` throws. With `"await": false`, the body does not await the call, and the scorer settles only when the signal of the trial aborts.
- `{ "scoreTogether": { "calls": [a, b], "complete": [1, 0] } }` calls both scorers in the order listed, then lets them finish one at a time in the requested order. Each emitted score stays in call order, followed by `assert`.
- A scorer with `s.skip` calls `ctx.skip(s.skip)`. A step with `"catchSkip": true` catches only that signal. A caught scorer skip leaves no score or gap in the emitted scores.

### Harness rules

- A body that returns normally without calling `run` or `score` passes: the runner's own assertions decide an assertion-only body.
- A body that throws a quality failure ends the trial in `fail`; its message is the `assert` score's reason, including for a task error passed through `run`.
- Core reads a scorer's `name`, `version` and `score` once: when it validates the definition, or when it accepts a `score` call. It records and calls that snapshot, so a scorer that changes itself while it scores cannot rename or merge its score. `score` still runs with the original scorer as its receiver.
- A refusal of the `run` attachment (an input that the task made invalid, an output that core cannot read) is a `run` call that core refused: it ends the trial in `error` even when the body caught it.
- A scorer that throws a quality failure records a failing score and `score` throws as for any failed score; a body that catches it can pass.
- An infrastructure error from a scorer ends the trial in `error` even when caught.
- An unawaited or unsettled `run` or `score` ends the trial in `error` with `TypeError: run() was not awaited` or `TypeError: score() was not awaited`, even if the body threw afterward.
- In TypeScript, `.then()` counts as consuming the original promise. Core still refuses an unsettled call at body return, but cannot tell whether the body waited for a discarded downstream chain. Return or await the chain.
- Both forms use the [same retry policy](scenarios.md).
- In Python, a task that raises `asyncio.CancelledError` during a trial raises it in both plain and async test bodies. `except Exception` does not catch it. If it leaves the body, the trial ends in `error` (infrastructure).
- In Python, only a scorer that finishes with a score and no outstanding cancellation supplies a score.
- A cancelled scorer ends the trial in `error` even if its waiter times out or the body shields the await or catches cancellation. The first sticky problem remains the trial error, and unfinished scorer siblings stop without waiting for the trial timeout.
- Caller or suite cancellation still propagates through the owner.
- If a wait times out before the score coroutine starts, it does not count as awaiting the scorer.
- A scorer that has already ended cancelled still reports its infrastructure error; otherwise the unawaited call is misuse.
- TypeScript seals the returned score and its data before exposure to the body.
- Python returns a detached copy of a score's JSON data. Neither body can change what checks or reporters read.
- The automatic `run` attachment records the JSON snapshots it validated, not a second read of task values. The body still receives the original task return.

Python's blocking `eval_run` and `eval_score` fixtures are for a plain body. If the body calls one on an event loop, for example inside `asyncio.run`, it starts no work and the trial ends in `error` with class `misuse`, even if the body catches the refusal.

Python's `eval_run.typed(task)` gives the fixture the input and output types of `task`. TypeScript infers them from the eval. The call raises a misuse error when `task` is not the same object as the task of the eval, so a declared type cannot differ from what `eval_run` calls.

In Vitest and Jest, an awaited `.not.toPass()` refusal is sticky misuse even when caught. It calls no scorer and records an `error` trial with no score. Python and node:test have no scoring matcher.

### Fixture outcomes

The fixture's `expected` records trial outcomes and scores, the case verdict and counts, an input hash when present, and the case-test report or error.

- A trial can also specify its recorded `errorClass`, with `null` for no class.
- Optional `runOk` pins `RunCompleted.summary.ok`.
- A `misuse` error comes from a bad call that core detected, such as an unawaited call, invalid input or scorer, changed first input, reused scorer name or invalid score.
- The test fails with the trial error's class, not `InfrastructureError`.
- Both `packages/core/test/spec-fixtures.test.ts` and `python/core/tests/test_spec_test_form.py` run this fixture.

## Adapter reports

See [Suite lifecycle](#suite-lifecycle) for declaration, dispatch and close rules. [Outcomes and evidence](usage-and-rates.md#outcomes-and-evidence) distinguishes run OK from a counted verdict in the CLI.

`fixtures/adapter-reports.json` has these lists:

- `cases`: each row has `title`, `result`, and either `report` or `error`. `result` is a JSON `CaseResult` with `caseId`, `outcome`, `reason`, `trials`, `passes`, `failures` and `errors`. Each recorded trial has `trial`, `outcome`, `scores` and `error`. A `report` is `{ "status": "pass", "warning"? }` or `{ "status": "skip", "message" }`.

  A case with outcome `error` fails its runner test. The test error's `kind` distinguishes an ordinary failure from infrastructure:

  | `kind`           | TypeScript exception  | Python exception      |
  | ---------------- | --------------------- | --------------------- |
  | `failure`        | `Error`               | `AssertionError`      |
  | `infrastructure` | `InfrastructureError` | `InfrastructureError` |

  `message` is the whole test error message. Use the last trial's stack, cause and class only when that trial ended in `error`. `trial-outcomes.json` records misuse origin, which result JSON alone cannot identify.

  A case row also has `needs` (required passes) and `trials` (the displayed trial counts). A failed or errored case's message starts with these counts.

  An `xfail` case skips with its reason. An `xpass` case passes with a warning to remove its mark; it does not fail the runner. A runner's own warning-as-error policy can still fail its process.

- `checks`: `title`, `checks` (the `CheckResult` of each set check) and the answer of the test of the set checks, as above.
- `close`: `title`, `summary` (`cases`, `checks`, `ok`, optional `stoppedBy` and `usage`), `reporterErrors` (`name` and `message`), optional `checks` (the `CheckResult` of each set check), `coverage` and `tokenBudget` (the option of the run). `lines` are what `close()` raises for the suite, one line each, in this order:
  - `reporter error: <name>: <message>` for each reporter error.
  - `run stopped early by <cause>: not every case ran to a verdict` when `stoppedBy` is set.
  - `no case ran to a verdict` when no case and no set check ended in `fail` or `error`, the run did not stop early, and the run has case outcomes but none of `pass`, `fail`, `xfail` or `xpass`. Such a run is not `ok`. This line does not apply when no case ran, for example when a name filter selected the set-check test alone.
  - A line for each check in `fail` or `error` when `checksReported` is `false`. Suite close reports any failure the checks test did not deliver, including when the runner interrupted that test during reporter drain. The fixture defaults to `true`.
  - `set check "<name>" has an incomplete trial sample: partial: <observed> of <requested> trials ran. Run every requested trial.` when a built-in trial-rate check skipped with missing observations, even when its public reason reports case coverage instead.
  - `set checks are partial: <k> of <n> cases skipped while they ran: <cases>. A set check over part of the cases is not a pass. Make the cases run, or mark them \`skip\` in the dataset.` when a genuinely partial skipped check covered a runtime skip (`ctx.skip`, `filter`, the token budget). Reason text alone does not supply coverage. Count all unmarked cases with results for the denominator. Count each covered runtime skip once, in dataset order. Show the reason in parentheses when present. Name the first five cases and append ` and <m> more` for the rest.
  - `tokenBudget set but the task reported no usage: call ctx.addUsage` when the run has a `tokenBudget`, `usage` has no token, and at least one case has an outcome other than `skip`: the budget counts only the tokens that reach `ctx.addUsage`, so it could stop nothing.
- `vocabulary`: the lines are in the words of TypeScript. A Python test replaces each `typescript` text with its `python` text before it compares.

The `close` rows give coverage separately from check text. `coverage` holds `skipped` case IDs with optional reasons, the `counted` denominator, and `trials` with check names and observed/requested counts. Omitted coverage means no omissions to report.

An error before a case verdict names its cause: `run aborted before the verdict`, `case aborted before the verdict`, or `run finished before the verdict`. Append `; last error: <name>: <message>` only if the last trial ended in `error`; an earlier superseded error is not appended.

pytest-xdist attributes a partial set check only to its covered cases missing from that worker, after removing pytest skips learned from all workers. A deliberate skip because every covered case is `xfail` or `xpass` is not partial; unrelated worker cases never explain it.

## Suite lifecycle

### Declaration

`describeEval` calls `declare` immediately, outside the runner suite. Hooks registered there apply to the whole file, once per runner test rather than per trial.

JavaScript adapters must pass a `SuiteScope` to `testsFor(scope)`. The adapter owns one `createSuiteScopes()` lookup for its collecting context.

- The lookup gives each collecting file a scope. A runner with no file uses one shared scope for `undefined`.
- In a scope, a second suite with the same eval name and exact labels throws during declaration, even through a helper or across `import` and `require` of the same installed adapter.
- Enumerating the same suite in the same scope is safe. A suite cannot move to another scope.
- With default isolation, a node:test declaration error fails the file even if a filter excludes every case. Node.js 22.23.4 with `isolation: 'none'` can discard a file-load error after some tests are declared.

Pytest collection and session or worker runs use the definition-form case IDs and marks captured at declaration. Each run owns its state for cases and reporter delivery. The adapter reads the selected items' marks when the first admitted test starts the run, after collection hooks finish.

Use real timers. If the adapter detects a fake `performance` or `setTimeout` when the run opens, every test of the suite fails with the same `TypeError`, even after restoring real timers. No run starts or writes history. If a later trial starts with fake timers, the case ends in `error` and the run records it.

node:test `mock.timers` is not detected and can hold a trial deadline until the clock advances. Before Node.js 24, `--test-timeout` also limits the test file. The adapter can turn off test and hook timeouts, not that file deadline.

### Dispatch

In a definition suite, requested cases and look-ahead cases share one numeric `concurrency` limit. At one, overlapping requests run in sequence without look-ahead. Above one, a request outside the look-ahead window reserves an available slot or waits. A full queue does not skip a requested test.

- Pytest definition suites omit `skip` cases from look-ahead. A native `skipif` or `xfail` mark, an application fixture or a registered application or third-party `pytest_runtest_setup` hook makes the suite serial. Pytest admits each case after setup, before its task starts. Pytest still applies `--runxfail`.
- node:test does not expose selected names for programmatic name filters with `isolation: 'none'`, so look-ahead can start cases the runner does not report. Set `concurrency: 1`. The adapter also cannot exclude filters supplied through `NODE_OPTIONS`; pass them on the command line or set `concurrency: 1`.
- For node:test in CI, use default process isolation and no name or skip filters to keep `set checks` selected. Eval verdicts do not cover native suite failures. The [node:test README](../packages/node-test/README.md) gives native exit status on tested releases.

In the test form, `concurrent: true` in `describeEval` lets Vitest or node:test schedule its case tests together. It does not start case work ahead of the runner test. The default is `false`, also for `undefined`; other values are invalid. The runner still applies focus and name filters. Trials within a case run in order. The `set checks` test runs after the selected tests and their hooks and sees their trials in declaration order.

- Vitest schedules concurrent cases as one group using `maxConcurrency`. The set-check test stays sequential. Use `testExpect(expect)` for the current test's local `expect`, so matcher scores and refused assertion features belong to that test. Snapshot assertions on it are refused even if a runner hook created it. Pass case data explicitly to custom asymmetric matchers, which bind to the `expect` that registered them.
- node:test places concurrent tests in a `cases` child suite. The `set checks` test is its sibling. Rerun hints include the child in the case path and omit selectors that also match a generated child suite.
- Jest refuses `concurrent: true` at declaration because case tests do not have independent `expect` state. pytest's `describe_eval` has no such option. Pytest runs tests serially unless pytest-xdist distributes them.

A suite test runs once. Concurrent callers join its in-flight execution and receive the same report or original error; later calls replay it. In Python, cancelling one waiter cancels the shared execution and propagates cancellation to its other waiters.

The [shared guards](scenarios.md#guards-late-work-and-late-reporters) govern dispatch and settlement. A case abort or trial timeout does not directly cancel siblings, but its trial error can reach the run-wide `maxErrors` limit. A TypeScript runner hook that throws its own error ends the case in `error` without another trial. A body exception that passes through a runner hook keeps its usual classification.

Vitest and Jest clear refused assertion state when a trial ends, including at its deadline. A timeout keeps its error and the retry does not inherit a refused feature from the timed-out trial.

### Close

`close()` stops admitting look-ahead cases and stops active cases in both forms, including a serial definition case. Python cancels each active case and waits for bounded trial cleanup before finishing reporters. TypeScript aborts the suite signal. No task or body starts after closing. `Run.finish()` alone does not cancel an active case.

- Closing alone does not add `stoppedBy: "signal"`. If a caller canceled a running trial first and close would omit its case result, the run records `signal` and `ok: false`. TypeScript look-ahead cases settle in `error` before `RunCompleted`; unfinished serial cases have no completion events. Python records neither case nor trial completion for interrupted work. [suite-close.json](fixtures/suite-close.json) pins serial events and [abort-origin.json](fixtures/abort-origin.json) distinguishes closing from caller cancellation.
- Python runners pass `interrupted=True` to `close()` when the session was interrupted. A selected case left unfinished stops the run by `signal` unless another cause stopped it first. `owned` restricts the selection to cases assigned to this session, excluding runner skips. Cases the run started always count. Completed runs keep their results.
- If a TypeScript serial filter closes its suite, the admitted test fails with `the suite ended` regardless of the filter's return value. It records neither trial nor case completion.
- A fresh case or set-check test skips without opening a run. If a test already began initializing the run, `close()` joins initialization, waits for its reporters and reports its problems.
- In TypeScript, each serial runner signal stops only its own case. A request waiting for capacity does not call its filter or task after a cutoff. Core records the same skipped case and reason as for a case blocked before its first trial. Set checks count that skip as missing evidence, not deselection. A run-wide cutoff counts in `stoppedBy` even if the suite closes before the case gets a slot. Close alone skips the runner test without recording a case or adding a stop cause. [suite-close.json](fixtures/suite-close.json) pins these rules.
- Close uses its entry time for queued deadline checks. A deadline that passes during queue shutdown does not add a stop cause.

## Config comparisons

TypeScript `forConfigs(configs, run)` takes a nonempty array of configs.

- Each config must supply a `labels` map of string values.
- Maps can have different keys.
- The helper validates and snapshots all label maps before it calls `run`.
- It refuses duplicate maps, regardless of key order, and names both zero-based indexes.
- Full maps determine identity, as for suite declarations.
- An invalid label map throws a `TypeError` classified as misuse, not a quality failure if a trial calls the helper.

For each config, in input order, the helper calls `run(config, { labels })` with the original config and its captured labels.

- A later change to the input labels does not change the captured labels.
- The helper returns the callback results in input order.
- It does not wait for promises or set trial policy.
- Pass the options to `describeEval`, `evalSuite`, or `runEval` to record the labels.
- `report --by` separates different label values.
- `compare --by` pairs matching label values across two histories; to compare two distinct configs, select one history per config and use `compare --by=` to pair by eval name alone.

In Python, use `pytest.mark.parametrize` to run a standalone definition with distinct `labels` for each parameter. Separately declared `describe_eval` and `eval_suite` suites still refuse a duplicate eval name and label map in one file.

## Fixtures

- `trial-counts.json`: the trial counts that the test of a case shows: `<passes>/<passes + failures> trials passed`, then `, 1 error` or `, <n> errors` when trials ended in `error`. The message of a failed or errored case adds the verdict, `, needs <k>`. Each row has `passes`, `failures`, `errors`, an optional `needs` and `text`.
- `run-attachment.json`: a task that settles before the trial ends records `run` as `{ input, output }`, or `{ input }` if it threw. The input is snapshotted at settlement, after the task's mutations. If the task threw and its input is not JSON, record `not JSON: <reason>` and keep the task's error. An unreadable value uses `the value could not be read`. If the task returned, an invalid input is misuse, and so is an output that throws while core reads it (`run: the output could not be read`): never a quality failure. An output that is not valid event JSON becomes its `describeValue` text. The test form treats such a refusal as a refused `run` call: it ends the trial in `error`, also when the body caught it. A task that calls `ctx.skip` records none. `ctx.attach` reserves the name `run`.
- `suite-identities.json`: two suite declarations in one test file (`base`, `head`) and whether their eval name and full label mappings are equal (`duplicate`). Both languages check all definition/test-form pairings. Label key order does not matter; a missing label is not a literal `-` or an empty string. Lone surrogates remain valid label strings. Separate test files may reuse an identity. Both forms capture labels at declaration, before the TypeScript `declare` callback. Registration and `RunStarted` use those captured values. `reusedLabels` uses one mapping for two declarations and edits it between them.

## Real-runner contracts

Each normal runner invocation must exit without a signal and with status 1 for a reported failed test or suite error, otherwise status 0. Shards use their own reports, not the union's verdict.

The contract accepts one schema-valid run ID per file, from `RunStarted` to `RunCompleted`.

- Invalid event lines are reported with their file and line number; they do not stop other files from being checked.
- Each completed trial needs its start and counts once toward the terminal case's passes, failures or errors.
- A start need not complete.
- A case skipped before work needs no start.
- Only the dedicated abort probe may omit the terminal for its interrupted `abort` case `hangs`.

The contract compares these counts with the expected runner report, including when a worker exposes only test states. The final run summary must count distinct case and check terminals by outcome; an omitted bucket means zero. The contract does not infer `summary.ok` from these counts.
