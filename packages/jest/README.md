# @trialkit/jest

Run trialkit evals as Jest tests. Each case is one test, and its body runs as the trials of the case.

- `describeEval(name, options, (it) => { ... })` is the test form. Start with it.
- `evalSuite(definition, options)` is the definition form, for an eval that a script also runs (`runEval`, `calibrate`).

Both forms declare one Jest suite: one test for each case, named by the case id, and a last test, `set checks`, when the eval has set checks. Each run writes a JSON Lines file to `eval-results/`, unless the `reporters` option says otherwise.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/jest @trialkit/core jest
```

- Peers: `@trialkit/core` and `jest` (`^29.0.0 || ^30.0.0`). The package has no runtime dependencies.
- It has a CommonJS build, which Jest loads in a CommonJS project, and an ESM build.
- Node.js 22.23.4 or later.
- TypeScript 5.4 or later, because the types use `NoInfer`. The types resolve under every `moduleResolution`, `node10` included, which a `ts-jest` project with `module: commonjs` uses.
- Jest runs TypeScript test files with your transformer (`@swc/jest`, `babel-jest` with a TypeScript preset, or `ts-jest`). The adapter needs no setting for it.

## Example

```ts
// classify.eval.test.ts
import { expect } from '@jest/globals';
import { describeEval } from '@trialkit/jest';
import { exact } from '@trialkit/scorers';
import { classify } from '../src/classify'; // the app's code: (text, { signal }) => Promise<string>
import { tickets } from './tickets'; // [{ id, input, expected, tags? }, ...]

describeEval('classify', { task: classify, trials: 3, verdict: 'majority' }, (it) => {
  it('double-charge', async ({ run }) => {
    expect(await run('I was charged twice.')).toBe('billing');
  });

  it('crash', { tags: ['regression'] }, async ({ run }) => {
    expect(await run('I see an error on upload.')).toBe('bug');
  });

  it.for(tickets)('$id', async ({ input, expected }, { run, score }) => {
    await score(exact(), await run(input), expected);
  });
});
```

Run it with `jest`. Call `describeEval` at the top level of the test file. In a CommonJS test file, use `const { describeEval } = require('@trialkit/jest');`.

- Each run writes `eval-results/classify.<run id>.jsonl` in the working directory, for `trialkit report` and `trialkit compare`.
- `it.for` is the table form, with the signature of the `test.for` of Vitest: `(row, ctx)`. The `it.each` of Jest passes the fields of an array row as separate arguments, which leaves no fixed place for the context.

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

`describeEval` checks the name and the options when you call it. A wrong one fails the test file (`Test suite failed to run`) with one error that names the option and the value. A key that is not an option throws too (`"trial" is not an option; did you mean "trials"?`). An eval with no test throws, and so do `it.for([])` and a callback that returns a promise.

### One trial policy for each block

Each `describeEval` call is its own eval, with its own trial policy, its own run and its own series in a report. There is no policy for one case: put a case that needs another bar in a block of its own, with a distinct name.

```ts
describeEval('classify', { task: classify, trials: 3, verdict: 'majority' }, (it) => {
  it('double-charge', async ({ run }) => {
    expect(await run('I was charged twice.')).toBe('billing');
  });
});

describeEval('classify-strict', { task: classify, trials: 20, verdict: { atLeast: 16 } }, (it) => {
  it('crash', async ({ run }) => {
    expect(await run('I see an error on upload.')).toBe('bug');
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
- `it.only` and `it.skip` are the `test.only` and `test.skip` of Jest. The cases that do not run are left out, as by a name filter, so a set check that covers one is partial.

The body gets the trial context (`caseId`, `trial`, `signal`, `traceId`, `attach`, `addUsage`, `metric`, `skip`), `run` and `score`. Each trial calls the body again with a new context.

- `run(input)` calls the task with the input and the trial context, and returns its output as it is. The input must be JSON, and the call records the attachment `run`. The input of the first `run` call of a trial is the input of the case: a later trial that calls `run` with another input ends in `error`.
- `score(scorer, output, expected?)` runs a scorer or a judge in this trial and records its score. When the score does not pass, `score` throws `<scorer name>: <reason>`, and the trial fails.
- Await both. A `run` or `score` call that the body did not await, or that has not settled when the body returns, ends the trial in `error` (`run() was not awaited`). Its test error is a `TypeError`, not an `InfrastructureError`, as for every mistake in the use of trialkit.

### Optional `toPass` matcher

`score` is the primary form. To use `toPass`, register it once in your Jest setup file:

```ts
import { expect } from '@jest/globals';
import { evalMatchers } from '@trialkit/jest';

expect.extend(evalMatchers);
```

The adapter does not augment Jest types. Add this consumer-owned declaration file, and include it
in `tsconfig.json`:

```ts
// trialkit-matchers.d.ts
import type { Scorer } from '@trialkit/core';

declare module 'expect' {
  interface Matchers<R extends void | Promise<void>, T = unknown> {
    toPass<I, O, E>(scorer: Scorer<I, O, E>, expected?: E): Promise<void>;
  }
}
```

`await expect(output).toPass(scorer, expected?)` records the same score as `await
score(scorer, output, expected?)`. The expected type infers from the scorer. Call it only in a
`describeEval` body. You MUST await it. Runner matcher APIs consume a discarded matcher's promise,
so trialkit cannot detect that mistake; use `score` when you need an unawaited-call error. `.not`,
a call outside a running trial, or a call after the trial ends is an error.

### How a trial ends

- A body that returns passes.
- A body that throws is sorted by the rule of [Errors](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors) in the `@trialkit/core` README. A value about infrastructure is an `error`: a timeout, an abort, an HTTP error status from 400 to 599, a network failure, or the brand of `infrastructureError`, on the value or on one of its causes.
- Any other thrown value fails the trial: a failed `expect` of Jest (also a custom matcher), an error of `node:assert`, the error of a score that does not pass, a `SyntaxError` of a parser, a `TypeError` in the app.
- What the task throws follows the same rule, also an assertion error. A body can catch it, but an error about infrastructure still ends the trial in `error`.
- `ctx.skip(reason)` skips the case. When the counted trials already decided the verdict, the verdict stays: a later trial runs only with `earlyStop: false`, and a skip in it changes nothing.

Each trial that passes or fails also records the score `assert@1`: 1 when the body passed, and 0 with the message of what the body threw when it failed. Each case records `inputHash`, the hash of its input, and `trialkit compare` leaves out a case whose input changed.

## Results in the Jest output

- **Trial counts.** Jest has no annotations, so the adapter prints one line for each case with `console.info`: `<suite name> > <case id>: <outcome>, <counts>`, for example `classify > crash: pass, 2/3 trials passed`. Jest shows it with the test file, and `--silent` hides it. A retried test (`jest.retryTimes`) prints it once.
- **A failed case.** The message starts with the counts and the verdict: `0/2 trials passed, needs 2; <message of the last failing trial>`. One line follows for each other trial that did not pass. The error is the error of the last failing trial, so Jest prints the code frame of the `expect` or `score` call.
- **An error case.** The message is one line: `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>`. Its stack is that of the throw in the task, so the code frame points there, and the cause of the error of the task follows as `Cause`.
- **Skip and warning.** Jest cannot skip a test that is running. So a case that did not run to a verdict passes its test, and the adapter prints a line: `console.info` for a skip (`<suite name> > <case id>: skipped (<reason>)`), or `console.warn` for a warning (`<suite name> > <case id>: <text>`). `set checks` does the same. It passes with a note when every check skipped, and with a warning when only some did. The reporters of the run still record the true outcome: use `consoleReporter()` from `@trialkit/core` to see it in the Jest output.

A failure of `set checks`, and of a case of the definition form, has no frame in your code. The error gets the stack of the `describeEval` or `evalSuite` call, so Jest shows the code frame of that line.

If a name filter leaves out `set checks`, the closing hook still reports each failed or errored check. It does not repeat a failure that the check's test already reported.

## Runner features that do not combine with trials

A test of an eval runs once for all the trials of its case. These Jest features therefore work differently:

| Feature                                                | What trialkit does                                                                                                                                                                                                                                                            |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expect.assertions(n)`, `expect.hasAssertions()`       | Refused. Jest counts the assertions of all the trials of the test. The adapter reads the state of `expect` after each trial: the case ends in `error`, and the message says why.                                                                                              |
| Snapshots (`toMatchSnapshot`, `toMatchInlineSnapshot`) | Refused. Each trial asserts on a new output, so a snapshot would hold the output of one trial. The adapter compares the snapshot counters of the file after each trial: the case ends in `error`, and the message says why. Assert on the parts of the output that must hold. |
| `beforeEach`, `afterEach`                              | They run once for each test, so the trials of a case share their state (a mock with a call count). Make per-trial state in the body: `run`, `score` and the context are new in each trial.                                                                                    |
| `jest.retryTimes(n)`, and the Jest timeout             | A retry reports the first result and runs nothing. The timeout is turned off for the tests of an eval, and `trialTimeoutMs` limits each trial.                                                                                                                                |
| `it.concurrent`, `it.failing`                          | Not in `it`. Bodies stay in runner order: body order is trial order, and set checks must run last. Use the `xfail` mark.                                                                                                                                                      |

Jest has no `expect.soft`.

For parallel test-form evals, put independent blocks in separate test files with distinct eval names. Jest can run the files in parallel. Keep each set check in the file with all its cases.

## In Jest

- **Globals.** The adapter takes `describe`, `test`, `afterAll` and `expect` from `@jest/globals`, so it also works with the Jest option `injectGlobals: false`.
- **Test names.** `jest -t <case id>` runs one case. The pattern is a regular expression. Jest matches it against the names of the suites and the test name, joined with a space (`outcomes flaky`). A pattern that matches the suite name runs the whole eval. Jest reports the tests that the pattern drops as skipped.
- **Timeouts.** There is no Jest timeout for the tests of an eval. A case runs up to `trials + errorRetries` trials, and a reporter can upload when it closes, so the default `testTimeout` of Jest (5 s) would stop a model call. `0` would mean that default, so the adapter sets the timeout of each test and of the closing hook to 2147483647 ms, the longest that Jest accepts. Limit each trial with `trialTimeoutMs`: core ends a trial that takes longer, after 120 seconds by default.
- **Cancel.** A Jest test has no abort signal, so the adapter runs the case without one. Jest has no other way to end a test that is running, so the trial timeout is the one limit on a case.
- **Fake timers.** Refused. A trial that starts with the fake timers of Jest (`fakeTimers` in the Jest config, or `jest.useFakeTimers()`) does not run, and the case ends in `error`. Fake timers would stop the time limit of the trial, and the adapter turned the Jest timeout off. Call `jest.useRealTimers()` in the file of the eval. The legacy fake timers (`legacyFakeTimers: true`) are mock functions that the adapter cannot tell from a spy, so it does not detect them: do not use them in an eval file.
- **The closing hook.** It is an `afterAll` hook. Jest does not attach an `afterAll` error to a suite, so when the hook fails, Jest fails the test file (`Test suite failed to run`). The tests keep their outcomes. The hook fails when:
  - a reporter threw;
  - the run stopped early, for example at the `tokenBudget`;
  - cases ran, but none ran to a verdict (for example, every case skipped);
  - a set check is partial because a case skipped while it ran (`ctx.skip`, `filter`). Jest passes such a test, with a console line;
  - `tokenBudget` is set, but no trial reported a token.
- **Declaration.** `describeEval` calls its callback when you call it, not inside the Jest `describe`. A hook that you declare in the callback (`beforeEach`) therefore applies to the whole test file. Declare hooks outside it.
- **Order.** Jest runs the tests of a file in order, unless a test is `test.concurrent`, and the adapter never makes one.
- **Random order is not supported.** `jest --randomize` (and the `randomize` option) shuffles the tests of a suite, and Jest has no option to keep the order of one suite. The `set checks` test ends the run, so it must run after the cases. Run eval files without `--randomize`, for example in their own Jest project.
- **Sharding.** `jest --shard=<index>/<count>` runs a part of the test files. Jest shards by file, so one file with several evals runs in one shard. Together, the shards report what one run reports.
- **Workers.** Jest runs test files in separate workers. The default reporter writes one file for each run, so two workers never share a file. Give a file reporter of your own `{ dir }` for the same reason.
- **Objects of another realm.** Jest runs each test file in its own vm context, so the result of `fetch(...).json()` is an object of another realm. `@trialkit/core` accepts it as a plain object.
- **Errors named `AssertionError`.** Jest rewrites an error with the name `AssertionError`, or the code `ERR_ASSERTION`, as a failure of `node:assert`. So the error of a failed `score` has the name `Error`, and the adapter knows it by identity.

## The definition form

`evalSuite(definition, options)` declares the suite of an eval that you define with `defineEval` from `@trialkit/core`. Use it when a script and a test run one definition, for example `runEval` with `concurrency` over a model matrix, or `calibrate`:

```ts
// capital-cities.eval.test.ts
import { evalSuite } from '@trialkit/jest';
import { capitalCities } from './capital-cities.eval';

evalSuite(capitalCities, { concurrency: 4, trialTimeoutMs: 30_000 });
```

Its options are `SuiteOptions`: the rows above from `name` to `filter`, plus `concurrency`. The latter has the meaning of `runEval`'s option: cases at the same time, an integer of at least 1 or `Infinity`, default 1. The trial fields (`trials`, `verdict`, `earlyStop`, `errorRetries`) and the checks belong to the definition.

Look-ahead starts only when the first case test runs. Jest has no public list of selected tests. With `-t` or `--testNamePattern` in the command arguments, or a pattern exposed by `expect.getState()`, look-ahead is disabled: cases start only in their own tests. An excluded case costs nothing. For filters supplied only through Jest configuration or a programmatic runner, set `concurrency: 1`.

Without a name filter, up to `concurrency` cases can run while Jest awaits the current test. Each test still reports its own case. Results stay in dataset order; events from different cases can interleave, but each case keeps its event order. A thrown callback aborts in-flight work. Tasks started ahead cannot depend on their tests' `beforeEach` setup. `tokenBudget` can overshoot by about one trial per concurrent case. `runTimeoutMs` and `maxErrors` default to off; when either stops work, its `stoppedBy` value (`'runTimeout'` or `'maxErrors'`) fails the closing hook.

[Runner adapters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#runner-adapters) in the `@trialkit/core` README describes what each case outcome does to its test, the `set checks` test, one suite per model, and the closing hook.

## Jest versions

- The contract suite runs the same evals, in both forms, with the latest Jest 29 and the latest Jest 30. Both versions report the same outcomes.
- Each version runs all tests, a name pattern for one case, a name pattern for `set checks`, a file with `it.only`, `jest.retryTimes(2)`, `injectGlobals: false`, and two shards. The test files are CommonJS, and Jest runs them in one process.
- There is no abort run, because a Jest test has no abort signal.
- [Design section 10](https://github.com/lzehrung/trialkit/blob/main/docs/design.md#10-runner-adapters) describes the contract suite.
