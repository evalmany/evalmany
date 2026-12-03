# @trialkit/vitest

Run trialkit evals as Vitest tests: each case is one test, repeated by its trial policy.

## Install

```sh
npm install --save-dev @trialkit/vitest @trialkit/core vitest
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peers: `@trialkit/core` and Vitest `^4.1.12 || ^5.0.3` (Vitest 3 is not supported: upgrade it first); Vitest 5 also needs `vite`. No other dependencies: your installed Vitest is used. CI runs the adapter contract on the floor of each supported major. ESM only. In a CommonJS project use `moduleResolution: bundler`, TypeScript 5.8+ `nodenext`, or a dynamic import with `node16`.

## Example

```ts
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';

// Your app's own function. This stub keeps the example runnable: call your model here.
const classify = (ticket: string): string => (/charge|refund/i.test(ticket) ? 'billing' : 'other');

describeEval(
  'classify',
  { task: classify, trials: 3, verdict: 'majority', earlyStop: false, labels: { model: 'stub' } },
  (it) => {
    it('billing', { tags: ['regression'] }, async ({ run }) => {
      expect(await run('I was charged twice.')).toBe('billing');
    });
  },
);
```

- Declare at the top level; run `vitest run`, or select a case with `vitest run -t billing`. Bare `vitest` watches your files and repeats every eval, with its model calls, on each save.
- The default reporter writes `eval-results/<eval name>.<run id>.jsonl`, with every input and output: add `eval-results/` to `.gitignore`. `reporters: []` writes nothing.
- `task` gets `(input, ctx)`: pass `ctx.signal` to your model call and send its usage to `ctx.addUsage`. If the task calls an HTTP API by hand, throw `infrastructureError(message)` for a reply that is not 2xx: a plain `Error` is a `fail`.

To type-check with `tsc`, this `tsconfig.json` is enough:

```json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "esnext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true
  }
}
```

## Reference

Exports: `describeEval`, `evalSuite`, `evalMatchers`, and the types `EvalOptions`, `SuiteOptions`, `EvalIt` and `EvalTestContext`. Both forms declare one test per case and a final `set checks` test when checks exist. See [runner adapters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#runner-adapters) for outcome mapping and closing rules.

Give each eval in a collecting file a different name or full set of labels, even when it comes from a helper. See the [suite identity rules](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#adapter-reports).

`evalSuite` runs a reusable `defineEval` definition. Jest and `node:test` share the test form. With `--reporter=verbose`, Vitest prints trial counts for every case; the default reporter prints them only for failing cases.

## Options of `describeEval`

`describeEval(name, options, declare)` uses `name` as eval name and dataset id. Its `options` is `EvalOptions` from `@trialkit/vitest`. The table also lists `evalSuite` options; its task, trial policy and checks come from the definition.

| Option           | Default                       | Meaning                                                                                                                                             |
| ---------------- | ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`           | Required                      | Async or synchronous `(input, ctx) => output` called by `run`.                                                                                      |
| `trials`         | `1`                           | Maximum counted trials; integer >= 1.                                                                                                               |
| `verdict`        | `'all'`                       | `'all'`, `'majority'`, or `{ atLeast: n }`.                                                                                                         |
| `earlyStop`      | `true`                        | Stop when remaining trials cannot change the verdict.                                                                                               |
| `errorRetries`   | `0`                           | Extra attempts for errors; non-negative integer.                                                                                                    |
| `checks`         | None                          | Uniquely named set checks, run in `set checks`.                                                                                                     |
| `name`           | Eval name                     | Runner suite name.                                                                                                                                  |
| `reporters`      | JSONL file in `eval-results/` | Replace default reporters; `[]` disables them.                                                                                                      |
| `trialTimeoutMs` | `120000`                      | Per-trial limit; integer 1–2147483647 ms.                                                                                                           |
| `runTimeoutMs`   | Off                           | Whole-run limit; integer 1–2147483647 ms.                                                                                                           |
| `maxErrors`      | Off                           | Positive error-trial limit, including retries.                                                                                                      |
| `labels`         | `{}`                          | String-valued run labels.                                                                                                                           |
| `config`         | None                          | JSON configuration snapshot and hash; see [run config](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#the-config-of-a-run). |
| `partialChecks`  | `'skip'`                      | Outcome for partial checks: `'skip'` or `'fail'`.                                                                                                   |
| `tokenBudget`    | No budget                     | Positive input-plus-output token limit, counting usage reported to `ctx.addUsage`.                                                                  |
| `filter`         | All cases                     | Predicate; nonmatching cases skip with `filtered out`.                                                                                              |
| `concurrency`    | `1`                           | `evalSuite` only; cases that run at once, a positive integer or `Infinity`.                                                                         |

In `describeEval`, `filter` receives a case with its id and marks, but its input is `undefined`.

Invalid options, unknown keys, no tests, `it.for([])`, and async declaration callbacks throw at declaration.

### One trial policy for each block

Options on a `describeEval` call apply to every test in its block. Each block has its own run and report series. See the [core outcomes](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes) for counted trials, retries and early stop.

To share a policy across blocks or definition suites, export the bound functions from a module such as `evals/trialkit.ts` and import them in your eval files:

```ts
import { withDefaults } from '@trialkit/vitest';

export const { describeEval, evalSuite } = withDefaults({
  trials: 10,
  verdict: 'majority',
  earlyStop: true,
});
```

`withDefaults` validates the four policy options from the table. A non-null value on a `describeEval` call or on the definition passed to `evalSuite` wins for that field. A missing, `undefined` or `null` field keeps the shared value. Fields not set anywhere use the table defaults.

## The tests

| Form                       | Meaning                                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `it(name, body)`           | Declare a case with a non-empty, unique id; `set checks` is reserved when checks exist.                                              |
| `it(name, marks, body)`    | Marks: `tags` is a string array; `metadata` has string, number, or boolean values; `skip` and `xfail` are reasons. Other keys throw. |
| `it.for(rows)(name, body)` | One case per row; `$key` or `$a.b` expands fields, row marks apply, and the body receives `(row, ctx)`.                              |
| `it.only`, `it.skip`       | Runner selection; excluded cases can make checks partial.                                                                            |

See the [name expansion rules](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md) for `it.for`.

Each trial receives a new context with `caseId`, `trial`, `signal`, `traceId`, `attach`, `log`, `span`, `spans`, `addUsage`, `metric`, `skip`, `run` and `score`.

- `await run(input)` calls the task and records a `run` attachment. Input must be JSON; the first call sets the case input, which must stay the same across trials. An unawaited or unsettled call makes the trial an error even if the body also fails.
- `await score(scorer, output, expected?)` records a score and throws on failure. `output` has the output type of the scorer: the output of the task, or evidence that the body builds from it (for example the object that `metricJudge` reads). An unawaited or unsettled call is an error.
- After the trial ended (a time limit, a stopped run), `run` and `score` reject with `<name>: the trial has ended`. A body that does not await such a call raises no unhandled rejection.

### Optional `toPass` matcher

Register `evalMatchers` in a Vitest setup file:

```ts
import { evalMatchers } from '@trialkit/vitest';
import { expect } from 'vitest';
expect.extend(evalMatchers);
```

The adapter does not augment types. Include a consumer declaration in `tsconfig.json`, using the signature for your Vitest major:

```ts
import type { Scorer } from '@trialkit/core';
import 'vitest';
declare module 'vitest' {
  // Vitest 5:
  interface Matchers<R extends void | Promise<void>, T = unknown> {
    toPass<I, E>(scorer: Scorer<I, T, E>, expected?: E): Promise<void>;
  }
}
```

For Vitest 4 replace `interface Matchers<R extends void | Promise<void>, T = unknown>` with `interface Matchers<T = any>`.

Jest uses its own `expect` module augmentation; see the [Jest matcher declaration](https://github.com/lzehrung/trialkit/blob/main/packages/jest/README.md#optional-topass-matcher).

`await expect(output).toPass(scorer, expected?)` records the same score as `score`. It is valid only inside an active `describeEval` trial; `.not`, outside-trial calls, and calls after the trial ends are errors. Always await it: Vitest consumes discarded matcher promises, so use `score` for strict await checks.

Catching an awaited `.not.toPass()` refusal does not clear the misuse: the trial stays `error`, records no score and calls no scorer.

### How a trial ends

A returning body passes. Any throw is a `fail`, except an infrastructure error (an SDK HTTP error status, a timeout, a network error or your own `infrastructureError(message)`), which ends the trial in `error`; the shared [outcome](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes) and [error](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors) rules have the details. A body can catch a task error, for example to assert a refusal. Rethrow infrastructure errors: a body that swallows one owns the verdict and can pass. A scorer's infrastructure error and misuse end the trial in `error` even when caught. `ctx.skip(reason)` skips unless a verdict is already decided. Each pass or fail records `assert@1`; each case records its input hash for comparison. Misuse wins over a body error: a refused runner feature first, then an unawaited call, then a rejected core call, then the error that the body threw.

```ts
import { isInfrastructureError } from '@trialkit/core';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';

describeEval(
  'refusal',
  {
    task: (input: string) => {
      if (!input.trim()) throw new Error('empty input');
      return input;
    },
    reporters: [],
  },
  (it) => {
    it('refuses empty input', async ({ run }) => {
      let refusal: unknown;
      try {
        await run('');
      } catch (error) {
        if (isInfrastructureError(error)) throw error;
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(Error);
      expect((refusal as Error).message).toMatch(/empty input/);
    });
  },
);
```

## Results in the Vitest output

| Result               | Output                                                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Counts               | `trials` annotation, such as `2/3 trials passed`. `--reporter=verbose` shows it for every case; the default reporter shows it for a failure only.                               |
| Failure              | `0/2 trials passed, needs 2; <last failure>` (`needs` is the passes that the verdict requires) plus other non-passing trials; Vitest retains the thrown error's diff and frame. |
| Infrastructure error | `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>`, with the task stack and cause.                                                                            |
| Misuse               | Keeps its error class and call frame, e.g. `TypeError: ... run() was not awaited`.                                                                                              |
| Skip / warning       | `ctx.skip(note)` for skip or xfail; xpass passes with a warning annotation; partly skipped checks also warn.                                                                    |

Failed or errored cases add a bounded `logs` annotation before the error. Passing-case logs stay in reporters and the history report.

The `afterAll` hook fails the suite for reporter errors, early stop, no verdict despite cases running, unreported failed or errored checks, checks partial because a case skipped while running, or a token budget with no reported tokens. If `set checks` is filtered out or interrupted before reporting a failure, the hook reports it instead. Runner-excluded cases do not themselves fail the hook. A check that skips because all its cases are `xfail` or `xpass` is not partial; a runtime skip outside its `where` does not fail the hook. Check failures and definition-form case failures use the declaration stack.

The hook also fails for a skipped trial-rate check with an incomplete sample, even if a separate case was excluded by the runner.

## Runner features that do not combine with trials

| Feature                                                                        | Rule                                                                                                                    |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| A failed `expect.soft`, `expect.assertions`, `expect.hasAssertions`, snapshots | Refused; the case ends in `error`.                                                                                      |
| Fake timers                                                                    | Clock-marked fake timers are refused; use `vi.useRealTimers()`. A call-through spy on the real `setTimeout` is allowed. |
| `beforeEach`, `afterEach`, `test.extend`                                       | Run once per test; trials share fixture state. Create per-trial state in the body.                                      |
| Retries, repeats, runner timeout                                               | Disabled; trial policy and `trialTimeoutMs` control attempts and time.                                                  |
| `it.concurrent`, `it.fails`                                                    | Not provided; use `xfail` and separate files for parallel blocks.                                                       |

## In Vitest

- Tests are ordered with `concurrent: false`, `shuffle: false`, `retry: 0`, `repeats: 0`, even under sequence flags. Vitest 4 joins suite and case names with a space for `-t`; Vitest 5 uses `>`. Match the case id alone.
- Each test and the closing hook have Vitest timeout `0`; `trialTimeoutMs` defaults to 120 seconds. Vitest's test signal reaches the case and aborts the trial on cancellation. The closing hook aborts a trial that still runs (a test that Vitest abandoned), then finishes the run.
- `describeEval` calls `declare` immediately, outside `describe`; hooks declared there apply to the whole file. Workers run files separately; use `{ dir }` for custom file reporters.
- Import the production code in a component eval, so that `vitest run --changed` selects the eval when that code changes.

## The definition form

`evalSuite(definition, options = {})` takes a `defineEval` definition and `SuiteOptions`: the options from `name` through `filter` above plus `concurrency` (default `1`, integer >= 1 or `Infinity`). Policy and checks belong to the definition.

Look-ahead begins with the first selected test and uses Vitest's selected modes, so `-t` and `only` do not start excluded cases. Tests report in order, results remain in dataset order, events may interleave, and each case's trials are sequential. A thrown callback or cancelled test aborts in-flight cases. Ahead-started tasks cannot rely on their own test's `beforeEach`; a token budget can overshoot by about one trial per concurrent case.
