# @trialkit/node-test

Run trialkit evals as `node:test` tests. Each case is one test, and its body runs as the trials of the case.

- `describeEval(name, options, (it) => { ... })` is the test form. Start with it.
- `evalSuite(definition, options)` is the definition form, for an eval that a script also runs (`runEval`, `calibrate`).

Both forms declare one `node:test` suite: one test for each case, named by the case id, and a last test, `set checks`, when the eval has set checks. Each run writes a JSON Lines file to `eval-results/`, unless the `reporters` option says otherwise.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/node-test @trialkit/core
```

- Peer: `@trialkit/core`. The package has no other peer and no runtime dependencies: `node:test` is part of Node.js.
- It has an ESM build and a CommonJS build.
- Node.js 22.12 or later.
- TypeScript 5.4 or later, because the types use `NoInfer`.

## Example

```ts
// classify.eval.test.ts
import assert from 'node:assert/strict';
import { describeEval } from '@trialkit/node-test';
import { exact } from '@trialkit/scorers';
import { classify } from '../src/classify.ts'; // the app's code: (text, { signal }) => Promise<string>
import { tickets } from './tickets.ts'; // [{ id, input, expected, tags? }, ...]

describeEval('classify', { task: classify, trials: 3, verdict: 'majority' }, (it) => {
  it('double-charge', async ({ run }) => {
    assert.equal(await run('I was charged twice.'), 'billing');
  });

  it('crash', { tags: ['regression'] }, async ({ run }) => {
    assert.equal(await run('I see an error on upload.'), 'bug');
  });

  it.for(tickets)('$id', async ({ input, expected }, { run, score }) => {
    await score(exact(), await run(input), expected);
  });
});
```

Run it with `node --test`. Call `describeEval` at the top level of the test file. In a CommonJS test file, use `const { describeEval } = require('@trialkit/node-test');`.

- Each run writes `eval-results/classify.<run id>.jsonl` in the working directory, for `trialkit report` and `trialkit compare`.
- `node:test` has no table form, so `it.for` has the signature of the `test.for` of Vitest: `(row, ctx)`.
- The example is TypeScript. Node.js strips the types: on by default from Node.js 22.18, and with `--experimental-strip-types` in Node.js 22.12. Each relative import has the `.ts` extension, as type stripping needs. Or compile first.

## Options of `describeEval`

`describeEval(name, options, declare)`. The `name` is the eval name, which is also the dataset id. `options` has these fields (`EvalOptions` from `@trialkit/core/adapter` is the type). Only `task` is required.

Declare each eval name and label mapping once per test file. `describeEval` and `evalSuite` reject a second suite in that file with the same eval name and value-equal labels. Label key order, the suite display name and config do not change this check. It is per test file, not per process.

| Option           | Meaning                                                                                                                                                                                                                            | Default                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `task`           | The function that `run` calls, usually the app's own entry: `(input, ctx) => output`. It may be async. `ctx` is the trial context (`signal`, ...).                                                                                 | Required.                                                                                     |
| `trials`         | The most trials of a case that count toward the verdict. An integer of at least 1.                                                                                                                                                 | `1`                                                                                           |
| `verdict`        | How many trials must pass: `'all'`, `'majority'` or `{ atLeast: n }`.                                                                                                                                                              | `'all'`                                                                                       |
| `earlyStop`      | Stop when the remaining trials cannot change the verdict.                                                                                                                                                                          | `true`                                                                                        |
| `errorRetries`   | Extra trials for trials that end in `error`. They do not count toward `trials`. An integer of at least 0.                                                                                                                          | `0`                                                                                           |
| `checks`         | Set checks over the cases, with unique names, for example `rate({ name: 'all pass' }).atLeast(0.9)`. They run in the `set checks` test.                                                                                            | None.                                                                                         |
| `name`           | The suite name. Set it when one file runs the same eval several times, for example once for each model.                                                                                                                            | The eval name.                                                                                |
| `reporters`      | `Reporter[]`. They receive the events of the run, in place of the default file. `[]` records nothing.                                                                                                                              | A `jsonlFile` that writes `eval-results/<eval name>.<run id>.jsonl` in the working directory. |
| `trialTimeoutMs` | Aborts a trial that takes longer. The trial ends in `error`. An integer from 1 to 2147483647.                                                                                                                                      | `120000` (2 minutes).                                                                         |
| `runTimeoutMs`   | Whole-run deadline, in milliseconds. An integer from 1 to 2147483647. Aborts running trials and prevents new work.                                                                                                                 | Off.                                                                                          |
| `maxErrors`      | Stops the run after this many error trials, including retries. A positive integer.                                                                                                                                                 | Off.                                                                                          |
| `labels`         | Free-form labels for the run, for example the git commit or the model. Each value is a string.                                                                                                                                     | None.                                                                                         |
| `config`         | The configuration under test, a JSON object: for example the model, the effort and the prompts. The run records it on `RunStarted`, with its hash.                                                                                 | None.                                                                                         |
| `partialChecks`  | `'skip'` or `'fail'`: the outcome of a set check when some of its cases did not run.                                                                                                                                               | `'skip'`                                                                                      |
| `tokenBudget`    | Stops the run when its trials have used this many tokens. A positive integer. It counts only the tokens that reach `ctx.addUsage`: judges call it, and your task must call it for its own model calls. See the closing hook below. | No budget.                                                                                    |
| `filter`         | `(evalCase) => boolean`. A case that does not match skips with the reason `filtered out`.                                                                                                                                          | All cases.                                                                                    |

`describeEval` checks the name and the options when you call it. A wrong one fails the test file with one error that names the option and the value. A key that is not an option throws too (`"trial" is not an option; did you mean "trials"?`). An eval with no test throws, and so do `it.for([])` and a callback that returns a promise.

### One trial policy for each block

Each `describeEval` call is its own eval, with its own trial policy, its own run and its own series in a report. There is no policy for one case: put a case that needs another bar in a block of its own, with a distinct name.

```ts
describeEval('classify', { task: classify, trials: 3, verdict: 'majority' }, (it) => {
  it('double-charge', async ({ run }) => {
    assert.equal(await run('I was charged twice.'), 'billing');
  });
});

describeEval('classify-strict', { task: classify, trials: 20, verdict: { atLeast: 16 } }, (it) => {
  it('crash', async ({ run }) => {
    assert.equal(await run('I see an error on upload.'), 'bug');
  });
});
```

- With early stop (the default), `crash` stops after 16 passes, or after 5 failures, when 16 passes are no longer possible. With `earlyStop: false`, it runs all 20 trials.
- A trial that ends in `error` does not count toward `trials`. Only `errorRetries` runs an extra trial for it.
- A verdict that needs more passes than there are `trials` throws when you call `describeEval`.

## The tests

- `it(name, body)` declares one case. The name is the case id: a non-empty string, unique in the eval, and not `set checks` when the eval has set checks.
- `it(name, marks, body)` gives marks to the case. Any other key of `marks` throws, for example `timeout`: limit each trial with `trialTimeoutMs`.
  - `tags`: an array of strings.
  - `metadata`: an object whose values are strings, numbers or booleans.
  - `skip`: a reason. The case does not run.
  - `xfail`: a reason. A fail becomes `xfail`, and a pass becomes `xpass`, with a warning that says to remove the mark.
- `it.for(rows)(name, body)` declares one case for each row. In the name, `$key` stands for the field `key` of the row (`$a.b` for a nested field). The `tags`, `metadata`, `skip` and `xfail` fields of a row are the marks of its case. The body gets `(row, ctx)`.
- `it.only` and `it.skip` are the `only` and `skip` options of `node:test` (`--test-only` runs the `only` tests). The cases that do not run are left out, as by a name filter, so a set check that covers one is partial.

The body gets the trial context (`caseId`, `trial`, `signal`, `traceId`, `attach`, `addUsage`, `metric`, `skip`), `run` and `score`. Each trial calls the body again with a new context.

- `run(input)` calls the task with the input and the trial context, and returns its output as it is. The input must be JSON, and the call records the attachment `run`. The input of the first `run` call of a trial is the input of the case: a later trial that calls `run` with another input ends in `error`.
- `score(scorer, output, expected?)` runs a scorer or a judge in this trial and records its score. When the score does not pass, `score` throws `<scorer name>: <reason>`, and the trial fails.
- Await both. A `run` or `score` call that the body did not await, or that has not settled when the body returns, ends the trial in `error` (`run() was not awaited`). Its test error is a `TypeError`, not an `InfrastructureError`, as for every mistake in the use of trialkit.

### How a trial ends

- A body that returns passes.
- A body that throws is sorted by the rule of [Errors](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors) in the `@trialkit/core` README. A value about infrastructure is an `error`: a timeout, an abort, an HTTP error status from 400 to 599, a network failure, or the brand of `infrastructureError`, on the value or on one of its causes.
- Any other thrown value fails the trial: a failed assertion of `node:assert` (its `code` is `ERR_ASSERTION`), the error of a score that does not pass, a `SyntaxError` of a parser, a `TypeError` in the app.
- What the task throws follows the same rule, also an assertion error. A body can catch it, but an error about infrastructure still ends the trial in `error`.
- `ctx.skip(reason)` skips the case. When the counted trials already decided the verdict, the verdict stays: a later trial runs only with `earlyStop: false`, and a skip in it changes nothing.

Each trial that passes or fails also records the score `assert@1`: 1 when the body passed, and 0 with the message of what the body threw when it failed. Each case records `inputHash`, the hash of its input, and `trialkit compare` leaves out a case whose input changed.

## Results in the `node:test` output

- **Trial counts.** Every case test has a diagnostic (`t.diagnostic`), for example `2/3 trials passed`. The spec reporter prints it under the test, and TAP writes it as a comment.
- **A failed case.** The message starts with the counts and the verdict: `0/2 trials passed, needs 2; <message of the last failing trial>`. One line follows for each other trial that did not pass. The error is the one that the body threw (an assertion error, the error of a score, an error of the app), so the output shows its `actual` and `expected` values and its stack.
- **An error case.** The message is one line: `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>`. Its stack is that of the throw in the task, and the error of the task is its `cause`.
- **Skip and warning.** A case that did not run skips its test with `t.skip(note)`. A warning (an `xpass` case, or `set checks` with some checks skipped) is a diagnostic, `t.diagnostic('warning: <text>')`. It has no type: the text says `warning`.

A failure of `set checks`, and of a case of the definition form, has no frame in your code. The error gets the stack of the `describeEval` or `evalSuite` call.

If a name filter leaves out `set checks`, the closing hook still reports each failed or errored check. It does not repeat a failure that the check's test already reported.

## Runner features that do not combine with trials

A test of an eval runs once for all the trials of its case. These features therefore work differently:

| Feature                         | What trialkit does                                                                                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Snapshots (`t.assert.snapshot`) | Not reachable: the body gets the context of the eval, not the `TestContext` of `node:test`. Each trial would add a snapshot, and model output is not stable. Assert on the parts of the output that must hold.            |
| `mock.timers`                   | Do not enable them in an eval file. They stop the time limit of each trial (`trialTimeoutMs`), and the adapter turns `--test-timeout` off. The adapter does not detect them.                                              |
| `beforeEach`, `afterEach`       | They run once for each test, so the trials of a case share their state (a mock with a call count). Make per-trial state in the body: `run`, `score` and the context are new in each trial.                                |
| `--test-timeout`                | Turned off for the tests of an eval and for the closing hook. `trialTimeoutMs` limits each trial.                                                                                                                         |
| Concurrent tests                | Test bodies stay in runner order: body order is trial order, and set checks must run last. `test.concurrent` and `it.concurrent` are not supported. The `concurrency` option of `evalSuite` runs cases, not runner tests. |

`node:test` has no `expect.soft`, no `expect.assertions`, and no retries.

For parallel test-form evals, put independent blocks in separate test files with distinct eval names. node:test can run the files in parallel. Keep each set check in the file with all its cases.

## In node:test

- **Test names.** `node --test --test-name-pattern=<case id>` runs one case. The pattern is a regular expression. node:test matches it against the test name, the names of its suites, and the suite name and test name joined with a space (`outcomes flaky`). A pattern that matches the suite name runs the whole eval. A test that the pattern drops is not in the output at all: node:test does not report it as skipped.
- **Order and repeats.** The suite runs with `concurrency: false`, so the tests run in order, also in a suite that sets `concurrency`. node:test has no retries.
- **Timeouts.** There is no `node:test` timeout for the tests of an eval. `--test-timeout` sets a timeout for every test and hook that has none. But a case runs up to `trials + errorRetries` trials, and a reporter can upload when it closes. So the adapter sets the timeout of each test and of the closing hook to 2147483647 ms, the longest that `node:test` accepts. Limit each trial with `trialTimeoutMs`: core ends a trial that takes longer, after 120 seconds by default.
- **The test file timeout.** Node.js 22.12 also applies `--test-timeout` to the whole test file. The adapter cannot change that: with an eval file, set a large value or none.
- **Cancel.** `node:test` gives each test an abort signal, `t.signal`, and the adapter passes it to the case. `node:test` aborts it when it cancels the test, for example when the signal of a parent suite aborts. The running trial then ends in `error`, and the `ctx.signal` of the task and of the body aborts, so a model call that got this signal stops. The closing hook still ends the run.
- **The closing hook.** It is an `after` hook, and when it fails, `node:test` fails the suite. The tests keep their outcomes. The hook fails when:
  - a reporter threw;
  - the run stopped early, for example at the `tokenBudget`;
  - cases ran, but none ran to a verdict (for example, every case skipped);
  - a set check is partial because a case skipped while it ran (`ctx.skip`, `filter`);
  - `tokenBudget` is set, but no trial reported a token.
- **Declaration.** `describeEval` calls its callback when you call it, not inside the `describe` of `node:test`. A hook that you declare in the callback applies to the whole test file. Declare hooks outside it.
- **Random order is not supported.** `node --test --test-randomize` shuffles the tests of a suite (Node.js 22.12 has no such option; newer versions have it). `node:test` has no option to keep the order of one suite. The `set checks` test ends the run, so it must run after the cases. Run eval files without `--test-randomize`.
- **Sharding.** `node --test --test-shard=<index>/<count>` runs a part of the test files. node:test shards by file, so one file with several evals runs in one shard. Together, the shards report what one run reports.
- **Processes.** `node:test` runs each test file in its own process. The default reporter writes one file for each run, so two processes never share a file. Give a file reporter of your own `{ dir }` for the same reason.

## The definition form

`evalSuite(definition, options)` declares the suite of an eval that you define with `defineEval` from `@trialkit/core`. Use it when a script and a test run one definition, for example `runEval` with `concurrency` over a model matrix, or `calibrate`:

```js
// capital-cities.eval.test.mjs
import { evalSuite } from '@trialkit/node-test';
import { capitalCities } from './capital-cities.eval.mjs';

evalSuite(capitalCities, { concurrency: 4, trialTimeoutMs: 30_000 });
```

Its options are `SuiteOptions`: the rows above from `name` to `filter`, plus `concurrency`. The latter has the meaning of `runEval`'s option: cases at the same time, an integer of at least 1 or `Infinity`, default 1. The trial fields (`trials`, `verdict`, `earlyStop`, `errorRetries`) and the checks belong to the definition.

Look-ahead starts only when the first case test runs. node:test has no public list of selected tests. With `--test-name-pattern` or `--test-skip-pattern` in the process arguments, look-ahead is disabled: cases start only in their own tests. Excluded cases cost nothing. When a programmatic `run()` supplies name filters without command-line flags, set `concurrency: 1`.

Without a name filter, up to `concurrency` cases run while the runner awaits the current test. Each test still reports its own case. Results stay in dataset order; events from different cases can interleave, but each case keeps its event order. A thrown callback or an aborted runner test aborts in-flight cases. Tasks started ahead cannot depend on their tests' `beforeEach` setup. `tokenBudget` can overshoot by about one trial per concurrent case. `runTimeoutMs` and `maxErrors` default to off; when either stops work, its `stoppedBy` value (`'runTimeout'` or `'maxErrors'`) fails the closing hook.

[Runner adapters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#runner-adapters) in the `@trialkit/core` README describes what each case outcome does to its test, the `set checks` test, one suite per model, and the closing hook.

## Node.js versions

- The contract suite runs the same evals, in both forms, with `node:test` on the Node.js that runs it. CI runs it on Node.js 22.12 and on the current Node.js.
- It runs all tests, a name pattern for one case, a name pattern for `set checks`, an abort run, a file with `it.only`, and two shards.
- In the abort run, the task aborts the suite that wraps the eval, and the case must stop with its test. The `ctx.signal` of the task aborts because of the cancel, not because of the trial timeout.
- [Design section 10](https://github.com/lzehrung/trialkit/blob/main/docs/design.md#10-runner-adapters) describes the contract suite.
