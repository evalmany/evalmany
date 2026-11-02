# @trialkit/vitest

The Vitest adapter for trialkit. It runs an eval as ordinary Vitest tests, in two forms:

- `describeEval(name, options, (it) => { ... })` is the test form. Each `it` is one case, and the body of the test runs as the trials of the case. Use it first.
- `evalSuite(definition, options)` is the definition form: it declares the suite of an eval that a script also runs (`runEval`, `calibrate`).

Both forms declare one Vitest suite, with one test for each case, named by the case id, and a last test, `set checks`, when the eval has set checks. A person reads the result in the Vitest output. Each run writes a JSON Lines file to `eval-results/`, unless the `reporters` option says otherwise.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/vitest @trialkit/core vitest
```

Peers: `@trialkit/core` and `vitest` (`^4.0.0 || ^5.0.0`). The package has no runtime dependencies. It is ESM only. Node.js 22.12 or later (`engines.node` is `>=22.12`). Vitest 5 needs Node.js 22.12 or later and `vite` as a peer. The adapter adds neither: they are part of your runner setup.

TypeScript 5.4 or later, because the types use `NoInfer`. The types resolve under every `moduleResolution`. A TypeScript project without `"type": "module"` imports an ESM-only package with `moduleResolution: bundler`, or with `nodenext` in TypeScript 5.8 or later. With `node16`, TypeScript reports error TS1479: write `import()`, or set `"type": "module"`. Vitest loads test files as ESM, so a test file is not affected at run time.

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

Run it with `vitest run`. Call `describeEval` at the top level of the test file. `vitest run -t crash` runs one case, and `vitest run --changed` runs the file again when `classify` changes. Each run writes `eval-results/classify.<run id>.jsonl` in the working directory, for `trialkit report` and `trialkit compare`.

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

`describeEval` checks the name and the options when you call it, and a wrong one fails the test file with one error. The message names the option and the value (`trials must be an integer >= 1, got 0`). A key that is not an option throws too, and the message says where the option belongs or which option the key is close to (`"trial" is not an option; did you mean "trials"?`). An eval with no test throws too: a run that ran nothing must not pass. So do `it.for([])` and a callback that returns a promise: load data with a top-level `await` before `describeEval`.

## The tests

- `it(name, body)` declares one case. The name is the case id: a non-empty string, unique in the eval, and not `set checks` when the eval has set checks.
- `it(name, marks, body)` gives marks to the case: `tags` (an array of strings), `metadata`, `skip` (a reason: the case does not run, and its test skips) and `xfail` (a reason: a fail becomes `xfail`, and a pass becomes `xpass`, with a warning that says to remove the mark). Any other key of `marks` throws, for example `timeout`: limit each trial with `trialTimeoutMs`.
- `it.for(rows)(name, body)` declares one case for each row. In the name, `$key` stands for the field `key` of the row (`$a.b` for a nested field). The `tags`, `metadata`, `skip` and `xfail` fields of a row are the marks of its case. The body gets `(row, ctx)`.
- `it.only` and `it.skip` are the `only` and `skip` of Vitest. The cases that do not run are left out, as by a name filter, so a set check that covers one is partial.

The body gets the trial context (`caseId`, `trial`, `signal`, `traceId`, `attach`, `addUsage`, `metric`, `skip`) and two more members. Each trial calls the body again with a new context:

- `run(input)` calls the task with the input and the trial context, and returns its output as it is. The input must be JSON. It records the attachment `run`. The input of the first `run` call of a trial is the input of the case: a later trial that calls `run` with another input ends in `error`, because its trials would not measure one thing. Await it: `expect(run(x)).toBeTruthy()` and a bare `run(x)` check nothing, so a `run` call that the body did not await, or that has not settled when the body returns, ends the trial in `error` (`run() was not awaited`), also when the body then failed an assertion.
- `score(scorer, output, expected?)` runs a scorer or a judge in this trial and records its score. When the score does not pass, `score` throws an error, `<scorer name>: <reason>`, and the trial fails, as with a failed `expect`. Await it: a score that the body did not await, or that has not settled when the body returns, ends the trial in `error`.

The outcome of a trial: a body that returns passes. A body that throws is sorted by the rule of the [`@trialkit/core` Errors section](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors). A value about infrastructure (a timeout, an abort, an HTTP error status from 400 to 599, a network failure, the brand of `infrastructureError`, on the value or on one of its causes) is an `error`. Any other thrown value fails the trial: a failed `expect` (also an `expect.extend` matcher), the error of a score that does not pass, a `SyntaxError` of a parser, a `TypeError` in the app. What the task throws follows the same rule, also an assertion error (an invariant check in the app). A body can catch it, for example `await expect(run('')).rejects.toThrow('empty ticket')`, but an error about infrastructure ends the trial in `error` also then. `ctx.skip(reason)` skips the case. Each trial that passes or fails also records the score `assert@1`: 1 when the body passed, and 0 with the message of what the body threw when it failed. The test form can be compared: each case records `inputHash`, the hash of its input, and `trialkit compare` leaves out a case whose input changed.

## Results in the Vitest output

- **Trial counts.** Every case test has an annotation of type `trials`, for example `2/3 trials passed`, so a case that passed 2 of 3 trials does not look like one that passed 3 of 3. The verbose reporter prints it under the test.
- **A failed case.** The message starts with the counts and the verdict, `0/2 trials passed, needs 2; <message of the last failing trial>`, and one line for each other trial that did not pass. The error is the one that the body threw (an assertion error, the error of a score, an error of the app), so Vitest prints its diff and the code frame of the `expect`, `score` or `throw`. When the task threw, the frames are those of its `throw`.
- **An error case.** The message is one line, `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>`. Its stack is that of the throw in the task, so the code frame points there, and the cause of the task's error follows as `Caused by`. The brand `isInfrastructureError` reads is under a symbol key: Vitest copies every own string-keyed property of an error, also a non-enumerable one, into a `Serialized Error` block. A mistake in the use of trialkit (a `run` or `score` call that was not awaited, an input that is not JSON, a scorer result that is not valid, a refused runner feature) is not an infrastructure problem: the error keeps its class, `TypeError: 0/0 trials passed, 1 error, needs 2; TypeError: run() was not awaited`, and points at the call when it has one.
- **The closing hook.** It fails the suite when a reporter threw, when the run stopped early, when cases ran but none ran to a verdict (every case skipped), when a set check is partial because a case skipped while it ran (`ctx.skip`, `filter`: `set checks are partial: 1 of 3 cases skipped while they ran: "b" (no API key). …`), and when `tokenBudget` is set but no trial reported a token. A case that `it.skip`, `it.only` or a name filter left out does not count: you chose that.
- **Skip and warning.** A case that did not run skips its test with `ctx.skip(note)`: a `skip` mark with its reason, an `xfail` case with `xfail: <reason>`. A warning (an `xpass` case, or `set checks` with some checks skipped) is an annotation, `ctx.annotate(text, 'warning')`.

A failure of `set checks`, and of a case of the definition form, has no frame in your code. The error gets the stack of the `describeEval` or `evalSuite` call, so Vitest shows the code frame of that line.

## Runner features that do not combine with trials

A test of an eval runs once for all the trials of its case. These Vitest features therefore work differently:

| Feature                                                                       | What trialkit does                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `expect.soft`                                                                 | Refused. A soft failure does not end the trial, and Vitest fails the test whatever the verdict. After each trial the adapter looks for it: the case ends in `error`, use `expect`.                                                                                                         |
| `expect.assertions(n)`, `expect.hasAssertions()`                              | Refused. Vitest counts the assertions of all the trials of the test. The case ends in `error`, and the message says why.                                                                                                                                                                   |
| Snapshots (`toMatchSnapshot`, `toMatchInlineSnapshot`, `toMatchFileSnapshot`) | Refused. Each trial asserts on a new output, so a snapshot would hold the output of one trial. After each trial the adapter compares the counters of the snapshot state of the file: the case ends in `error`, and the message says why. Assert on the parts of the output that must hold. |
| Fake timers (`vi.useFakeTimers()`)                                            | Refused. The adapter turned the Vitest timeout off, so the time limit of a trial (`trialTimeoutMs`) is the only limit, and fake timers stop it. A trial that starts with fake timers does not run: the case ends in `error`. Call `vi.useRealTimers()` in the file of the eval.            |
| `beforeEach`, `afterEach`, `test.extend` fixtures                             | They run once for each test, so the trials of a case share their state (a mock with a call count). Make per-trial state in the body. `run`, `score` and the context are new.                                                                                                               |
| Retries, repeats and the timeout of Vitest                                    | Turned off for the tests of an eval. The trial fields (`trials`, `errorRetries`) own the trials, and `trialTimeoutMs` bounds each one.                                                                                                                                                     |
| `it.concurrent`, `it.fails`                                                   | Not in the `it` of `describeEval`. Concurrent cases break the order that `set checks` needs, and `fails` would invert a verdict. Use the `xfail` mark for a known failure.                                                                                                                 |

## In Vitest

- **Test names.** A test is named `<suite name> > <case id>`. `vitest run -t <case id>` runs one case. A pattern that spans the suite name and the case id differs between versions: Vitest 4 joins them with a space, and Vitest 5 with `' > '`. Use the case id alone.
- **Order and repeats.** The suite runs with the Vitest options `concurrent: false`, `shuffle: false`, `retry: 0` and `repeats: 0`. The tests therefore run in order, also with `--sequence.concurrent` or `--sequence.shuffle`, and Vitest does not retry a case.
- **Timeouts.** There is no Vitest timeout by default. The adapter sets the timeout of each test and of the closing hook to `0`. A case runs up to `trials + errorRetries` trials, and a reporter can upload when it closes. The default `testTimeout` of Vitest (5 s) would stop a model call. Limit each trial with `trialTimeoutMs`: core ends a trial that takes longer, after 120 seconds by default.
- **Cancel.** Vitest gives each test an abort signal, `ctx.signal`. The adapter passes it to the case. Vitest aborts it when it cancels the run, for example when a person presses Ctrl+C. The running trial then ends in `error`, and the `ctx.signal` of the task and of the body aborts. A model call that got this signal stops. The run still ends: the closing hook finishes it, and the reporters get a complete record in which the case has the outcome `error`.
- **The closing hook.** It is an `afterAll` hook. When it fails, Vitest fails the suite. It fails when a reporter threw, when the run stopped early, and when cases ran but none ran to a verdict (for example, every case skipped). The tests keep their outcomes.
- **Declaration.** `describeEval` calls its callback when you call it, not inside the Vitest `describe`. A hook that you declare in the callback (`beforeEach`) therefore applies to the whole test file. Declare hooks outside it.
- **Workers.** Vitest runs test files in separate workers. The default reporter writes one file for each run, so two workers never share a file. Give a file reporter of your own `{ dir }` for the same reason.

## The definition form

`evalSuite(definition, options)` declares the suite of an eval that you define with `defineEval` from `@trialkit/core`. Use it when a script and a test run one definition, for example `runEval` with `concurrency` over a model matrix, or `calibrate`:

```ts
// capital-cities.eval.test.ts
import { evalSuite } from '@trialkit/vitest';
import { capitalCities } from './capital-cities.eval';

evalSuite(capitalCities, { trialTimeoutMs: 30_000 });
```

Its options are `SuiteOptions`: the last seven rows of the table above (`name` to `filter`). The trial fields (`trials`, `verdict`, `earlyStop`, `errorRetries`) and the checks are fields of the definition, and `evalSuite` rejects them as options (`evalSuite: "trials" is not an option; trials is a field of the definition`). The [Runner adapters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#runner-adapters) section of the `@trialkit/core` README describes what each case outcome does to its test, the `set checks` test, one suite per model, and the closing hook.

## Vitest 4 and 5

- One package supports both. The contract suite runs the same evals, in both forms, in workspaces at Vitest 4.0.0, Vitest 5.0.0 and the latest Vitest 5. `fixtures/contract/expected.mjs` lists the outcomes that every version must report.
- The adapter imports only from `vitest`: `describe`, `test`, `afterAll` and `expect`, and the `skip` and `annotate` methods, the `task` and the `signal` of the test context. These have the same shape in both versions. The declarations of the package do not reference Vitest types.
- The contract suite runs a test file with `it.only` in each version (with `--allowOnly`: Vitest refuses a focused test under `CI=true` without it) and checks that only the focused test runs and the others are skipped. Its tables have `invariant` cases: a plain `Error` that a task or a test body throws is a `fail`, not an `error`.
- The contract suite also cancels a run in each version, and checks that the abort signal of the test stops the running case. It also runs in a vm context (`--pool=vmThreads`), where `fetch().json()` returns objects of another realm.
