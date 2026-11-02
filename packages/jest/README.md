# @trialkit/jest

The Jest adapter for trialkit. It runs an eval as ordinary Jest tests, in two forms:

- `describeEval(name, options, (it) => { ... })` is the test form. Each `it` is one case, and the body of the test runs as the trials of the case. Use it first.
- `evalSuite(definition, options)` is the definition form: it declares the suite of an eval that a script also runs (`runEval`, `calibrate`).

Both forms declare one Jest suite, with one test for each case, named by the case id, and a last test, `set checks`, when the eval has set checks. A person reads the result in the Jest output. Each run writes a JSON Lines file to `eval-results/`, unless the `reporters` option says otherwise.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/jest @trialkit/core jest
```

Peers: `@trialkit/core` and `jest` (`^29.0.0 || ^30.0.0`). The package has no runtime dependencies. It has a CommonJS build, which Jest loads in a CommonJS project, and an ESM build. Node.js 22.12 or later (`engines.node` is `>=22.12`). TypeScript 5.4 or later, because the types use `NoInfer`. The types resolve under every `moduleResolution`, `node10` included, which a `ts-jest` project with `module: commonjs` uses. Jest runs TypeScript test files with your transformer (`@swc/jest`, `babel-jest` with a TypeScript preset, or `ts-jest`): the adapter needs no setting for it.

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

In a CommonJS test file, use `const { describeEval } = require('@trialkit/jest');`. Run it with `jest`. Call `describeEval` at the top level of the test file. Each run writes `eval-results/classify.<run id>.jsonl` in the working directory, for `trialkit report` and `trialkit compare`. `it.for` is the table form, with the signature of Vitest's `test.for`: `(row, ctx)`. The `it.each` of Jest passes the fields of an array row as separate arguments, which leaves no fixed place for the context.

## Options of `describeEval`

`describeEval(name, options, declare)`. The `name` is the eval name, which is also the dataset id. `options` has these fields (`EvalOptions` from `@trialkit/core/adapter` is the type). Only `task` is required.

| Option           | Meaning                                                                                                                                                                                                                                                                                                                 | Default                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `task`           | The function that `run` calls, usually the app's own entry: `(input, ctx) => output`. It may be async. `ctx` is the trial context (`signal`, ...).                                                                                                                                                                      | Required.                                                                                     |
| `trials`         | The most trials of a case that count toward the verdict. An integer of at least 1.                                                                                                                                                                                                                                      | `1`                                                                                           |
| `verdict`        | How many trials must pass: `'all'`, `'majority'` or `{ atLeast: n }`.                                                                                                                                                                                                                                                   | `'all'`                                                                                       |
| `earlyStop`      | Stop when the remaining trials cannot change the verdict.                                                                                                                                                                                                                                                               | `true`                                                                                        |
| `errorRetries`   | Extra trials for trials that end in `error`. They do not count toward `trials`. An integer of at least 0.                                                                                                                                                                                                               | `0`                                                                                           |
| `checks`         | Set checks over the cases, with unique names, for example `rate({ name: 'all pass' }).atLeast(0.9)`. They run in the `set checks` test.                                                                                                                                                                                 | None.                                                                                         |
| `name`           | The suite name. Set it when one file runs the same eval several times, for example once for each model.                                                                                                                                                                                                                 | The eval name.                                                                                |
| `reporters`      | `Reporter[]`. They receive the events of the run, in place of the default file. `[]` records nothing.                                                                                                                                                                                                                   | A `jsonlFile` that writes `eval-results/<eval name>.<run id>.jsonl` in the working directory. |
| `trialTimeoutMs` | Aborts a trial that takes longer. The trial ends in `error`. An integer from 1 to 2147483647.                                                                                                                                                                                                                           | `120000` (2 minutes).                                                                         |
| `labels`         | Free-form labels for the run, for example the git commit or the model. Each value is a string.                                                                                                                                                                                                                          | None.                                                                                         |
| `partialChecks`  | `'skip'` or `'fail'`: the outcome of a set check when some of its cases did not run.                                                                                                                                                                                                                                    | `'skip'`                                                                                      |
| `tokenBudget`    | Stops the run when its trials have used this many tokens. A positive integer. It counts only the tokens that reach `ctx.addUsage` (judges call it; your task must call it for its own model calls). When it keeps a case from starting, the closing hook fails the suite; so it does when the trials reported no token. | No budget.                                                                                    |
| `filter`         | `(evalCase) => boolean`. A case that does not match skips with the reason `filtered out`.                                                                                                                                                                                                                               | All cases.                                                                                    |

`describeEval` checks the name and the options when you call it, and a wrong one fails the test file (`Test suite failed to run`) with one error. The message names the option and the value. A key that is not an option throws too (`"trial" is not an option; did you mean "trials"?`). An eval with no test throws too, and so do `it.for([])` and a callback that returns a promise. A `run` or `score` call that the body did not await ends the trial in `error` (`run() was not awaited`), and so does a mistake in the use of trialkit: its test error is a `TypeError`, not an `InfrastructureError`.

## The tests

- `it(name, body)` declares one case. The name is the case id: a non-empty string, unique in the eval, and not `set checks` when the eval has set checks.
- `it(name, marks, body)` gives marks to the case: `tags` (an array of strings), `metadata`, `skip` (a reason: the case does not run) and `xfail` (a reason: a fail becomes `xfail`, and a pass becomes `xpass`, with a warning that says to remove the mark). Any other key of `marks` throws, for example `timeout`: limit each trial with `trialTimeoutMs`.
- `it.for(rows)(name, body)` declares one case for each row. In the name, `$key` stands for the field `key` of the row (`$a.b` for a nested field). The `tags`, `metadata`, `skip` and `xfail` fields of a row are the marks of its case. The body gets `(row, ctx)`.
- `it.only` and `it.skip` are the `test.only` and `test.skip` of Jest. The cases that do not run are left out, as by a name filter, so a set check that covers one is partial.

The body gets the trial context (`caseId`, `trial`, `signal`, `traceId`, `attach`, `addUsage`, `metric`, `skip`) and two more members. Each trial calls the body again with a new context:

- `run(input)` calls the task with the input and the trial context, and returns its output as it is. The input must be JSON. It records the attachment `run`. The input of the first `run` call of a trial is the input of the case: a later trial that calls `run` with another input ends in `error`.
- `score(scorer, output, expected?)` runs a scorer or a judge in this trial and records its score. When the score does not pass, `score` throws an error, `<scorer name>: <reason>`, and the trial fails. Await it: a score that has not settled when the body returns ends the trial in `error`.

The outcome of a trial: a body that returns passes. A body that throws is sorted by the rule of the [`@trialkit/core` Errors section](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors). A value about infrastructure (a timeout, an abort, an HTTP error status from 400 to 599, a network failure, the brand of `infrastructureError`, on the value or on one of its causes) is an `error`. Any other thrown value fails the trial: a failed `expect` of Jest (also a custom matcher), an error of `node:assert`, the error of a score that does not pass, a `SyntaxError` of a parser, a `TypeError` in the app. What the task throws follows the same rule, also an assertion error. A body can catch it, but an error about infrastructure ends the trial in `error` also then. Each trial that passes or fails also records the score `assert@1`: 1 when the body passed, and 0 with the message of what the body threw when it failed. Each case records `inputHash`, the hash of its input, and `trialkit compare` leaves out a case whose input changed.

## Results in the Jest output

- **Trial counts.** Jest has no annotations, so the adapter prints one line for each case with `console.info`: `<suite name> > <case id>: <outcome>, <counts>`, for example `classify > crash: pass, 2/3 trials passed`. Jest shows it with the test file, and `--silent` hides it. A retried test (`jest.retryTimes`) prints it once.
- **A failed case.** The message starts with the counts and the verdict, `0/2 trials passed, needs 2; <message of the last failing trial>`, and one line for each other trial that did not pass. The error is the error of the last failing trial, so Jest prints the code frame of the `expect` or `score` call.
- **An error case.** The message is one line, `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>`. Its stack is that of the throw in the task, so the code frame points there, and the cause of the task's error follows as `Cause`.
- **Skip and warning.** Jest cannot skip a test that is running. A case that did not run to a verdict passes its test, and the adapter prints a line with `console.info` (`<suite name> > <case id>: skipped (<reason>)`) or `console.warn` (a warning: `<suite name> > <case id>: <text>`). `set checks` does the same: it passes with a note when every check skipped, and with a warning when only some did. The reporters of the run still record the true outcome, so use `consoleReporter()` from `@trialkit/core` to see it in the Jest output.

A failure of `set checks`, and of a case of the definition form, has no frame in your code. The error gets the stack of the `describeEval` or `evalSuite` call, so Jest shows the code frame of that line.

## Runner features that do not combine with trials

A test of an eval runs once for all the trials of its case. These Jest features therefore work differently:

| Feature                                                | What trialkit does                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `expect.assertions(n)`, `expect.hasAssertions()`       | Refused. Jest counts the assertions of all the trials of the test. After each trial the adapter reads the state of `expect`: the case ends in `error`, and the message says why.                                                                                                           |
| Snapshots (`toMatchSnapshot`, `toMatchInlineSnapshot`) | Refused. Each trial asserts on a new output, so a snapshot would hold the output of one trial. After each trial the adapter compares the counters of the snapshot state of the file: the case ends in `error`, and the message says why. Assert on the parts of the output that must hold. |
| `beforeEach`, `afterEach`                              | They run once for each test, so the trials of a case share their state (a mock with a call count). Make per-trial state in the body. `run`, `score` and the context are new.                                                                                                               |
| `jest.retryTimes(n)`, and the Jest timeout             | A retry reports the first result and runs nothing. The timeout is turned off for the tests of an eval. `trialTimeoutMs` bounds each trial.                                                                                                                                                 |
| `it.concurrent`, `it.failing`                          | Not in the `it` of `describeEval`. Concurrent cases break the order that `set checks` needs, and `failing` would invert a verdict. Use the `xfail` mark.                                                                                                                                   |

Jest has no `expect.soft`.

## In Jest

- **Globals.** The adapter takes `describe`, `test`, `afterAll` and `expect` from `@jest/globals`, so it also works with the Jest option `injectGlobals: false`.
- **Test names.** `jest -t <case id>` runs one case. The pattern is a regular expression. Jest matches it against the names of the suites and the test name, joined with a space (`outcomes flaky`). A pattern that matches the suite name runs the whole eval. Jest reports the tests that the pattern drops as skipped.
- **Timeouts.** There is no Jest timeout for the eval's tests. A case runs up to `trials + errorRetries` trials, and a reporter can upload when it closes. The default `testTimeout` of Jest (5 s) would stop a model call, and `0` would mean that default. The adapter therefore sets the timeout of each test and of the closing hook to 2147483647 ms, the longest that Jest accepts. Limit each trial with `trialTimeoutMs`: core ends a trial that takes longer, after 120 seconds by default.
- **Cancel.** A Jest test has no abort signal, so the adapter runs the case without one. The adapter turns the Jest timeout off, and Jest has no other way to end a test that is running, so the trial timeout is the one limit on a case.
- **Fake timers.** Refused: a trial that starts with the fake timers of Jest (`fakeTimers` in the Jest config, or `jest.useFakeTimers()`) does not run, and the case ends in `error`, because they would stop the time limit of the trial, and the adapter turned the Jest timeout off. Call `jest.useRealTimers()` in the file of the eval. The legacy fake timers (`legacyFakeTimers: true`) are mock functions that the adapter cannot tell from a spy, so it does not detect them: do not use them in an eval file.
- **The closing hook.** It is an `afterAll` hook. Jest does not attach an `afterAll` error to a suite, so when the hook fails, Jest fails the test file (`Test suite failed to run`). It fails when a reporter threw, when the run stopped early, when cases ran but none ran to a verdict (for example, every case skipped), when a set check is partial because a case skipped while it ran (`ctx.skip`, `filter`: Jest passes such a test, with a console line), and when `tokenBudget` is set but no trial reported a token. The tests keep their outcomes.
- **Declaration.** `describeEval` calls its callback when you call it, not inside the Jest `describe`. A hook that you declare in the callback (`beforeEach`) therefore applies to the whole test file. Declare hooks outside it.
- **Order.** Jest runs the tests of a file in order, unless a test is `test.concurrent`, and the adapter never makes one.
- **Random order is not supported.** `jest --randomize` (and the `randomize` option) shuffles the tests of a suite, and Jest has no option to keep the order of one suite. The `set checks` test ends the run, so it must run after the cases. Run eval files without `--randomize`, for example in their own Jest project.
- **Sharding.** `jest --shard=<index>/<count>` runs a part of the test files. Jest shards by file, so one file with several evals runs in one shard. Together the shards report what one run reports.
- **Workers.** Jest runs test files in separate workers. The default reporter writes one file for each run, so two workers never share a file. Give a file reporter of your own `{ dir }` for the same reason.
- **Objects of another realm.** Jest runs each test file in its own vm context, so the result of `fetch(...).json()` is an object of another realm. `@trialkit/core` accepts it as a plain object.
- **Errors named `AssertionError`.** Jest rewrites an error with the name `AssertionError`, or the code `ERR_ASSERTION`, as a failure of `node:assert`. The error of a failed `score` therefore has the name `Error`: the adapter knows it by identity.

## The definition form

`evalSuite(definition, options)` declares the suite of an eval that you define with `defineEval` from `@trialkit/core`. Use it when a script and a test run one definition, for example `runEval` with `concurrency` over a model matrix, or `calibrate`:

```ts
// capital-cities.eval.test.ts
import { evalSuite } from '@trialkit/jest';
import { capitalCities } from './capital-cities.eval';

evalSuite(capitalCities, { trialTimeoutMs: 30_000 });
```

Its options are `SuiteOptions`: the last seven rows of the table above (`name` to `filter`). The trial fields (`trials`, `verdict`, `earlyStop`, `errorRetries`) and the checks are fields of the definition, and `evalSuite` rejects them as options (`evalSuite: "trials" is not an option; trials is a field of the definition`). The [Runner adapters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#runner-adapters) section of the `@trialkit/core` README describes what each case outcome does to its test, the `set checks` test, one suite per model, and the closing hook.

## Jest versions

The contract suite (`fixtures/contract`, run by `scripts/contract.mjs`) runs the same evals, in both forms, in workspaces with the latest Jest 29 and the latest Jest 30, and compares the outcomes with `fixtures/contract/expected.mjs`. Each workspace runs the suite in these ways: all tests, a name pattern for one case, a name pattern for `set checks`, a run of a test file with `it.only` (Jest runs the focused test and reports the others as skipped), with `jest.retryTimes(2)`, with `injectGlobals: false`, and in two shards. The test files are CommonJS, and Jest runs them in one process. Jest 29 and Jest 30 report the same outcomes. There is no abort run: a Jest test has no abort signal. The tables have `invariant` cases: a plain `Error` that a task or a test body throws is a `fail`, not an `error`.
