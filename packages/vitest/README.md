# @trialkit/vitest

Run trialkit evals as Vitest tests. Each case is one test, and its body runs as the trials of the case.

- `describeEval(name, options, (it) => { ... })` is the test form. Start with it.
- `evalSuite(definition, options)` is the definition form, for an eval that a script also runs (`runEval`, `calibrate`).

Both forms declare one Vitest suite: one test for each case, named by the case id, and a last test, `set checks`, when the eval has set checks. Each run writes a JSON Lines file to `eval-results/`, unless the `reporters` option says otherwise.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/vitest @trialkit/core vitest
```

- Peers: `@trialkit/core` and `vitest` (`^4.0.0 || ^5.0.0`). The package has no runtime dependencies, and it is ESM only.
- Node.js 22.23.4 or later. Vitest 5 also needs `vite` as a peer. The adapter adds neither: they are part of your runner setup.
- TypeScript 5.4 or later, because the types use `NoInfer`. The types resolve under every `moduleResolution`.
- A TypeScript project without `"type": "module"` imports an ESM-only package with `moduleResolution: bundler`, or with `nodenext` in TypeScript 5.8 or later. With `node16`, TypeScript reports error TS1479: write `import()`, or set `"type": "module"`. Vitest loads test files as ESM, so a test file is not affected at run time.

## Example

```ts
// classify.eval.test.ts
import { exact } from '@trialkit/scorers';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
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

Run it with `vitest run`. Call `describeEval` at the top level of the test file.

- `vitest run -t crash` runs one case.
- `vitest run --changed` runs the file again when `classify` changes.
- Each run writes `eval-results/classify.<run id>.jsonl` in the working directory, for `trialkit report` and `trialkit compare`.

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

`describeEval` checks the name and the options when you call it. A wrong one fails the test file with one error that names the option and the value (`trials must be an integer >= 1, got 0`). A key that is not an option throws too. The message says where the option belongs, or which option the key is close to (`"trial" is not an option; did you mean "trials"?`).

An eval with no test throws, because a run that ran nothing must not pass. So do `it.for([])` and a callback that returns a promise: load data with a top-level `await` before `describeEval`.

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
  - `skip`: a reason. The case does not run, and its test skips.
  - `xfail`: a reason. A fail becomes `xfail`, and a pass becomes `xpass`, with a warning that says to remove the mark.
- `it.for(rows)(name, body)` declares one case for each row. In the name, `$key` stands for the field `key` of the row (`$a.b` for a nested field). The `tags`, `metadata`, `skip` and `xfail` fields of a row are the marks of its case. The body gets `(row, ctx)`.
- `it.only` and `it.skip` are the `only` and `skip` of Vitest. The cases that do not run are left out, as by a name filter, so a set check that covers one is partial.

The body gets the trial context (`caseId`, `trial`, `signal`, `traceId`, `attach`, `addUsage`, `metric`, `skip`), `run` and `score`. Each trial calls the body again with a new context.

- `run(input)` calls the task with the input and the trial context, and returns its output as it is.
  - The input must be JSON. The call records the attachment `run`.
  - The input of the first `run` call of a trial is the input of the case. A later trial that calls `run` with another input ends in `error`, because its trials would not measure one thing.
  - Await it. `expect(run(x)).toBeTruthy()` and a bare `run(x)` check nothing. So a `run` call that the body did not await, or that has not settled when the body returns, ends the trial in `error` (`run() was not awaited`). This also holds when the body then failed an assertion.
- `score(scorer, output, expected?)` runs a scorer or a judge in this trial and records its score. When the score does not pass, `score` throws `<scorer name>: <reason>`, and the trial fails, as with a failed `expect`. Await it: a score that the body did not await, or that has not settled when the body returns, ends the trial in `error`.

### Optional `toPass` matcher

`score` is the primary form. To use `toPass`, register it once in your Vitest setup file:

```ts
import { evalMatchers } from '@trialkit/vitest';
import { expect } from 'vitest';

expect.extend(evalMatchers);
```

The adapter does not augment Vitest types. Add this consumer-owned declaration file, and include it
in `tsconfig.json`. Use the declaration for your Vitest major:

```ts
// Vitest 4: trialkit-matchers.d.ts
import type { Scorer } from '@trialkit/core';
import 'vitest';

declare module 'vitest' {
  interface Matchers<T = any> {
    toPass<I, E>(scorer: Scorer<I, T, E>, expected?: E): Promise<void>;
  }
}
```

```ts
// Vitest 5: trialkit-matchers.d.ts
import type { Scorer } from '@trialkit/core';
import 'vitest';

declare module 'vitest' {
  interface Matchers<R extends void | Promise<void>, T = unknown> {
    toPass<I, E>(scorer: Scorer<I, T, E>, expected?: E): Promise<void>;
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
- Any other thrown value fails the trial: a failed `expect` (also an `expect.extend` matcher), the error of a score that does not pass, a `SyntaxError` of a parser, a `TypeError` in the app.
- What the task throws follows the same rule, also an assertion error (an invariant check in the app). A body can catch it, for example `await expect(run('')).rejects.toThrow('empty ticket')`. An error about infrastructure still ends the trial in `error`.
- `ctx.skip(reason)` skips the case. When the counted trials already decided the verdict, the verdict stays: a later trial runs only with `earlyStop: false`, and a skip in it changes nothing.

Each trial that passes or fails also records the score `assert@1`: 1 when the body passed, and 0 with the message of what the body threw when it failed. Each case records `inputHash`, the hash of its input, and `trialkit compare` leaves out a case whose input changed.

## Results in the Vitest output

- **Trial counts.** Every case test has an annotation of type `trials`, for example `2/3 trials passed`. So a case that passed 2 of 3 trials does not look like one that passed 3 of 3. The verbose reporter prints it under the test.
- **A failed case.** The message starts with the counts and the verdict: `0/2 trials passed, needs 2; <message of the last failing trial>`. One line follows for each other trial that did not pass. The error is the one that the body threw (an assertion error, the error of a score, an error of the app). So Vitest prints its diff and the code frame of the `expect`, `score` or `throw`. When the task threw, the frames are those of its `throw`.
- **An error case.** The message is one line: `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>`. Its stack is that of the throw in the task, so the code frame points there, and the cause of the error of the task follows as `Caused by`. The brand that `isInfrastructureError` reads is under a symbol key, because Vitest copies every own string-keyed property of an error into a `Serialized Error` block.
- **A mistake in the use of trialkit** is not an infrastructure problem: a `run` or `score` call that was not awaited, an input that is not JSON, a scorer result that is not valid, or a refused runner feature. The error keeps its class (`TypeError: 0/0 trials passed, 1 error, needs 2; TypeError: run() was not awaited`), and it points at the call when it has one.
- **Skip and warning.** A case that did not run skips its test with `ctx.skip(note)`: a `skip` mark with its reason, or an `xfail` case with `xfail: <reason>`. A warning (an `xpass` case, or `set checks` with some checks skipped) is an annotation, `ctx.annotate(text, 'warning')`.
- **The closing hook.** It is an `afterAll` hook, and when it fails, Vitest fails the suite. The tests keep their outcomes. The hook fails when:
  - a reporter threw;
  - the run stopped early, for example at the `tokenBudget`;
  - cases ran, but none ran to a verdict (every case skipped);
  - the `set checks` test did not run, and a check ended in `fail` or `error`;
  - a set check is partial because a case skipped while it ran (`ctx.skip`, `filter`): `set checks are partial: 1 of 3 cases skipped while they ran: "b" (no API key). …`;
  - `tokenBudget` is set, but no trial reported a token.

A case that `it.skip`, `it.only` or a name filter left out does not fail the hook: you chose that.

A failure of `set checks`, and of a case of the definition form, has no frame in your code. The error gets the stack of the `describeEval` or `evalSuite` call, so Vitest shows the code frame of that line.

## Runner features that do not combine with trials

A test of an eval runs once for all the trials of its case. These Vitest features therefore work differently:

| Feature                                                                       | What trialkit does                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `expect.soft`                                                                 | Refused. A soft failure does not end the trial, and Vitest fails the test whatever the verdict. The adapter looks for one after each trial: the case ends in `error`. Use `expect`.                                                                                           |
| `expect.assertions(n)`, `expect.hasAssertions()`                              | Refused. Vitest counts the assertions of all the trials of the test. The case ends in `error`, and the message says why.                                                                                                                                                      |
| Snapshots (`toMatchSnapshot`, `toMatchInlineSnapshot`, `toMatchFileSnapshot`) | Refused. Each trial asserts on a new output, so a snapshot would hold the output of one trial. The adapter compares the snapshot counters of the file after each trial: the case ends in `error`, and the message says why. Assert on the parts of the output that must hold. |
| Fake timers (`vi.useFakeTimers()`)                                            | Refused. The adapter turned the Vitest timeout off, so `trialTimeoutMs` is the only limit, and fake timers stop it. A trial that starts with fake timers does not run: the case ends in `error`. Call `vi.useRealTimers()` in the file of the eval.                           |
| `beforeEach`, `afterEach`, `test.extend` fixtures                             | They run once for each test, so the trials of a case share their state (a mock with a call count). Make per-trial state in the body: `run`, `score` and the context are new in each trial.                                                                                    |
| Retries, repeats and the timeout of Vitest                                    | Turned off for the tests of an eval. The trial fields (`trials`, `errorRetries`) own the trials, and `trialTimeoutMs` limits each one.                                                                                                                                        |
| `it.concurrent`, `it.fails`                                                   | Not in `it`. Bodies stay in runner order: body order is trial order, and set checks must run last. Use the `xfail` mark for a known failure.                                                                                                                                  |

For parallel test-form evals, put independent blocks in separate test files with distinct eval names. Vitest can run the files in parallel. Keep each set check in the file with all its cases.

## In Vitest

- **Test names.** A test is named `<suite name> > <case id>`. `vitest run -t <case id>` runs one case. A pattern that spans the suite name and the case id differs between versions: Vitest 4 joins them with a space, and Vitest 5 with `' > '`. Use the case id alone.
- **Order and repeats.** The suite runs with the Vitest options `concurrent: false`, `shuffle: false`, `retry: 0` and `repeats: 0`. So the tests run in order, also with `--sequence.concurrent` or `--sequence.shuffle`, and Vitest does not retry a case.
- **Timeouts.** There is no Vitest timeout by default: the adapter sets the timeout of each test and of the closing hook to `0`. A case runs up to `trials + errorRetries` trials, and a reporter can upload when it closes, so the default `testTimeout` of Vitest (5 s) would stop a model call. Limit each trial with `trialTimeoutMs`: core ends a trial that takes longer, after 120 seconds by default.
- **Cancel.** Vitest gives each test an abort signal, `ctx.signal`, and the adapter passes it to the case. Vitest aborts it when it cancels the run, for example on Ctrl+C. The running trial then ends in `error`, and the `ctx.signal` of the task and of the body aborts, so a model call that got this signal stops. The closing hook still ends the run, and the reporters get a complete record in which the case has the outcome `error`.
- **Declaration.** `describeEval` calls its callback when you call it, not inside the Vitest `describe`. A hook that you declare in the callback (`beforeEach`) therefore applies to the whole test file. Declare hooks outside it.
- **Workers.** Vitest runs test files in separate workers. The default reporter writes one file for each run, so two workers never share a file. Give a file reporter of your own `{ dir }` for the same reason.

## The definition form

`evalSuite(definition, options)` declares the suite of an eval that you define with `defineEval` from `@trialkit/core`. Use it when a script and a test run one definition, for example `runEval` with `concurrency` over a model matrix, or `calibrate`:

```ts
// capital-cities.eval.test.ts
import { evalSuite } from '@trialkit/vitest';
import { capitalCities } from './capital-cities.eval';

evalSuite(capitalCities, { concurrency: 4, trialTimeoutMs: 30_000 });
```

Its options are `SuiteOptions`: the rows above from `name` to `filter`, plus `concurrency`. The latter has the meaning of `runEval`'s option: cases at the same time, an integer of at least 1 or `Infinity`, default 1. The trial fields (`trials`, `verdict`, `earlyStop`, `errorRetries`) and the checks are fields of the definition, not options.

Look-ahead starts only when the first selected case test runs. It reads the selected test modes from Vitest's public test context, so `-t` and `only` do not start excluded cases. Runner tests still report their own case in order. Results stay in dataset order; events from different cases can interleave, but each case keeps its event order. Each case's trials remain sequential. A thrown callback or an aborted runner test aborts in-flight cases.

Tasks started ahead of a test cannot use that test's `beforeEach` setup. Keep task state in the task or the eval setup. `tokenBudget` still checks before each trial and can overshoot by about one trial per concurrent case. A guard that stops work records `stoppedBy: 'runTimeout'` or `'maxErrors'`, makes the run not `ok`, and fails the closing hook. `runTimeoutMs` and `maxErrors` default to off.

[Runner adapters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#runner-adapters) in the `@trialkit/core` README describes what each case outcome does to its test, the `set checks` test, one suite per model, and the closing hook.

## Vitest 4 and 5

- The contract suite runs the same evals, in both forms, at Vitest 4.0.0, Vitest 5.0.0 and the latest Vitest 5. It also runs a file with `it.only`, a cancelled run, and a run in a vm context (`--pool=vmThreads`), where `fetch().json()` returns objects of another realm.
- The adapter imports only `describe`, `test`, `afterAll` and `expect` from `vitest`, and the `skip` and `annotate` methods, the `task` and the `signal` of the test context. These have the same shape in both versions. The declarations of the package do not reference Vitest types.
- [Design section 10](https://github.com/lzehrung/trialkit/blob/main/docs/design.md#10-runner-adapters) describes the contract suite.
