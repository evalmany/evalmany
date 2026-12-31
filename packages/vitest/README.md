# @evalmany/vitest

Run evalmany evals as Vitest tests: each case is one test, repeated by its trial policy.

## Install

```sh
npm install --save-dev @evalmany/vitest @evalmany/core vitest
```

- **Requirements:** Node.js 22.23.4+ and TypeScript 5.4+.
- **Peers:** `@evalmany/core` and Vitest `^4.1.12 || ^5.0.3` (upgrade from Vitest 3 first); Vitest 5 also needs `vite`. No other dependencies; CI tests each major's floor.
- **Module format:** ESM only. In CommonJS projects, use `moduleResolution: bundler`, TypeScript 5.8+ `nodenext`, or a dynamic `import()` with `node16`.

## Example

Add an eval file such as `evals/classify.eval.test.ts`:

```ts
// evals/classify.eval.test.ts
import { describeEval } from '@evalmany/vitest';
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

Run it in run mode (bare `vitest` watches files and repeats model calls on every save) and generate a report:

```sh
npx vitest run evals --reporter=verbose
# Optional: filter to one case with -t billing
npx evalmany report eval-results --out eval-results/report.html
# Or Markdown: npx evalmany report eval-results --format markdown
```

- **Files and `.gitignore`:** The default reporter writes `eval-results/<eval slug>.<run id>.jsonl` ([slug rules](https://github.com/evalmany/evalmany/blob/main/spec/run-files.md)). Add `eval-results/` to `.gitignore`, use `redact` to remove private data, or pass `reporters: []` to write nothing.
- **Task context and errors:** `task` gets `(input, ctx)`. Pass `ctx.signal` to your model call and report token usage to `ctx.addUsage`. For manual HTTP calls, throw `infrastructureError(message)` on non-2xx replies (a plain `Error` counts as `fail`).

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

Exports: `describeEval`, `evalSuite`, `evalMatchers`, `testExpect`, `withDefaults`, and the types `EvalOptions`, `SuiteOptions`, `EvalIt` and `EvalTestContext`. Both forms declare one test per kept case and a final `set checks` test when checks exist. See [runner adapters](https://github.com/evalmany/evalmany/blob/main/packages/core/README.md#runner-adapters) for outcome mapping and closing rules.

Give each eval in a collecting file a different name or full set of labels, even when it comes from a helper. See the [suite identity rules](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md#adapter-reports).

`evalSuite` runs a reusable `defineEval` definition. Jest and `node:test` share the test form. With `--reporter=verbose`, Vitest prints trial counts for every case; the default reporter prints them only for failing cases.

## Options of `describeEval`

`describeEval(name, options, declare)` uses `name` as eval name and dataset id. Its `options` is `EvalOptions` from `@evalmany/vitest`. The table also lists `evalSuite` options; its task, trial policy and checks come from the definition.

| Option           | Default                       | Meaning                                                                                                                                                           |
| ---------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`           | Required                      | Async or synchronous `(input, ctx) => output` called by `run`.                                                                                                    |
| `trials`         | `1`                           | Maximum counted trials; integer >= 1.                                                                                                                             |
| `verdict`        | `'all'`                       | `'all'`, `'majority'`, or `{ atLeast: n }`.                                                                                                                       |
| `earlyStop`      | `true`                        | Stop when remaining trials cannot change the verdict.                                                                                                             |
| `errorRetries`   | `0`                           | Extra attempts for errors; non-negative integer.                                                                                                                  |
| `checks`         | None                          | Uniquely named set checks, run in `set checks`.                                                                                                                   |
| `name`           | Eval name                     | Runner suite name.                                                                                                                                                |
| `reporters`      | JSONL file in `eval-results/` | Replace default reporters; `[]` disables them.                                                                                                                    |
| `redact`         | Off                           | Replace recorded evidence before reporters. See [run redaction](https://github.com/evalmany/evalmany/blob/main/packages/core/README.md#redact-recorded-evidence). |
| `trialTimeoutMs` | `120000`                      | Per-trial limit; integer 1–2147483647 ms.                                                                                                                         |
| `runTimeoutMs`   | Off                           | Case-execution deadline; integer 1–2147483647 ms. Set checks and reporter closing can continue after it.                                                          |
| `maxErrors`      | Off                           | Positive error-trial limit, including retries.                                                                                                                    |
| `labels`         | `{}`                          | String-valued run labels.                                                                                                                                         |
| `config`         | None                          | JSON configuration snapshot and hash; see [run config](https://github.com/evalmany/evalmany/blob/main/packages/core/README.md#the-config-of-a-run).               |
| `partialChecks`  | `'skip'`                      | Outcome for partial checks: `'skip'` or `'fail'`.                                                                                                                 |
| `tokenBudget`    | No budget                     | Positive input-plus-output token limit, counting usage reported to `ctx.addUsage`.                                                                                |
| `filter`         | All cases                     | Predicate; nonmatching cases skip with `filtered out`.                                                                                                            |
| `sample`         | Off                           | `{ cases, seed }` keeps at most `cases` cases before filtering. See [case sampling](https://github.com/evalmany/evalmany/blob/main/spec/sampling.md).             |
| `concurrent`     | `false`                       | `describeEval` only; let Vitest or node:test run case tests concurrently. Jest refuses `true`.                                                                    |
| `concurrency`    | `1`                           | `evalSuite` only; cases that run at once, a positive integer or `Infinity`.                                                                                       |

In `describeEval`, `filter` receives a case with its id and marks, but its input is `undefined`.

Invalid options, unknown keys, no tests, `it.for([])`, and async declaration callbacks throw at declaration.

### Run cases concurrently

Set `concurrent: true` to let Vitest run case tests together, up to its `maxConcurrency`. Trials of one case still run in order. The `set checks` test runs after all selected case tests.

```ts
import { describeEval, testExpect } from '@evalmany/vitest';
import { expect } from 'vitest';

describeEval('normalize', { task: (text: string) => text.trim(), concurrent: true }, (it) => {
  it('left', async ({ run }) => testExpect(expect)(await run(' left')).toBe('left'));
  it('right', async ({ run }) => testExpect(expect)(await run('right ')).toBe('right'));
});
```

Call `testExpect(expect)` inside each concurrent trial to use its local assertions. In a serial trial or outside a trial it returns the `expect` you passed. Keep fixture state local to each concurrent case.

Pass case data explicitly to custom asymmetric matchers instead of reading shared matcher state such as `this.currentTestName`: Vitest binds these matchers to the `expect` that registered them.

```ts
import { describeEval, testExpect } from '@evalmany/vitest';
import { expect } from 'vitest';

const fromCase = (expected: string) => ({
  asymmetricMatch: (received: unknown) => received === expected,
  toString: () => `fromCase(${expected})`,
});

describeEval(
  'normalize with a matcher',
  { task: (text: string) => text.trim(), concurrent: true },
  (it) => {
    it('left', async ({ run }) => {
      const local = testExpect(expect);
      local(await run(' left')).toEqual(fromCase('left'));
    });
  },
);
```

### One trial policy for each block

Options on a `describeEval` call apply to every test in its block. Each block has its own run and report series. See the [core outcomes](https://github.com/evalmany/evalmany/blob/main/packages/core/README.md#outcomes) for counted trials, retries and early stop.

To share a policy across blocks or definition suites, export the bound functions from a module such as `evals/evalmany.ts` and import them in your eval files:

```ts
import { withDefaults } from '@evalmany/vitest';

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

See the [name expansion rules](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md) for `it.for`.

Each trial receives a new context with `caseId`, `trial`, `signal`, `traceId`, `attach`, `log`, `span`, `spans`, `addUsage`, `metric`, `skip`, `run` and `score`.

- `await run(input)` calls the task and records a `run` attachment. Input must be JSON; the first call sets the case input, which must stay the same across trials. An unawaited or unsettled call makes the trial an error even if the body also fails.
- `await score(scorer, output, expected?)` records a score, returns the `Score`, and throws on failure. `output` has the output type of the scorer: the output of the task, or evidence that the body builds from it (for example the object that `metricJudge` reads). An unawaited or unsettled call is an error.
- After the trial ended (a time limit, a stopped run), `run` and `score` reject with `<name>: the trial has ended`. A body that does not await such a call raises no unhandled rejection.

### Optional `toPass` matcher

Register `evalMatchers` in a Vitest setup file:

```ts
import { evalMatchers } from '@evalmany/vitest';
import { expect } from 'vitest';
expect.extend(evalMatchers);
```

The adapter does not augment types. Include a consumer declaration in `tsconfig.json`, using the signature for your Vitest major:

```ts
import type { Scorer } from '@evalmany/core';
import 'vitest';
declare module 'vitest' {
  // Vitest 5:
  interface Matchers<R extends void | Promise<void>, T = unknown> {
    toPass<I, E>(scorer: Scorer<I, T, E>, expected?: E): Promise<void>;
  }
}
```

For Vitest 4 replace `interface Matchers<R extends void | Promise<void>, T = unknown>` with `interface Matchers<T = any>`.

Jest uses its own `expect` module augmentation; see the [Jest matcher declaration](https://github.com/evalmany/evalmany/blob/main/packages/jest/README.md#optional-topass-matcher).

- `await expect(output).toPass(scorer, expected?)` records the same score as `score`.
- Valid only inside an active `describeEval` trial: `.not`, outside-trial calls, and calls after the trial ends are errors.
- Always `await` it. Vitest consumes discarded matcher promises, so use `score` when you need strict await checks.
- Catching an awaited `.not.toPass()` refusal does not clear the misuse: the trial stays `error`, records no score, and calls no scorer.

### How a trial ends

- A returning body passes, including an assertion-only body that calls neither `run` nor `score`. A thrown error fails the trial unless it is an infrastructure error (for example a timeout or network error), which ends the trial in `error` ([outcomes](https://github.com/evalmany/evalmany/blob/main/packages/core/README.md#outcomes), [errors](https://github.com/evalmany/evalmany/blob/main/packages/core/README.md#errors)).
- A body can catch a task error to assert a refusal, but rethrow infrastructure errors (`if (isInfrastructureError(error)) throw error`) so outages do not pass.
- A scorer's infrastructure error or misuse ends the trial in `error` even when caught. `ctx.skip(reason)` skips unless a verdict is already decided.
- Each pass or fail records `assert@1`, and each case records its input hash for comparison. Priority on conflict: refused runner feature, unawaited call, rejected core call, then body error.

```ts
import { isInfrastructureError } from '@evalmany/core';
import { describeEval } from '@evalmany/vitest';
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

The `afterAll` closing hook fails the suite for the reasons under [`close()`](https://github.com/evalmany/evalmany/blob/main/packages/core/README.md#suites).

Check failures and definition-form case failures use the declaration stack.

## Runner features that do not combine with trials

| Feature                                                                        | Rule                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A failed `expect.soft`, `expect.assertions`, `expect.hasAssertions`, snapshots | Refused; the case ends in `error`.                                                                                                                                                                                                          |
| Fake timers                                                                    | A detected fake `performance` or `setTimeout` at startup fails every test of the suite without writing history. At a later trial it ends the case in `error`. Use `vi.useRealTimers()`. A call-through spy on real `setTimeout` is allowed. |
| `beforeEach`, `afterEach`, `test.extend`                                       | Run once per test; trials share fixture state. Create per-trial state in the body.                                                                                                                                                          |
| Retries, repeats, runner timeout                                               | Disabled; trial policy and `trialTimeoutMs` control attempts and time.                                                                                                                                                                      |
| `it.concurrent`, `it.fails`                                                    | Not provided. Set suite option `concurrent: true` or mark a case `xfail`.                                                                                                                                                                   |

With `concurrent: true`, global `expect.assertions()` and `expect.hasAssertions()` are not checked; use `testExpect(expect)`.

A body that keeps running after its trial times out can still touch Vitest's global `expect`; stop work on `ctx.signal` or use `testExpect(expect)` in concurrent tests.

## In Vitest

- Shuffle, retries and repeats are disabled, even under sequence flags. Concurrency is off unless `describeEval` opts in. Vitest 4 joins suite and case names with a space for `-t`; Vitest 5 uses `>`. Match the case id alone.
- Each test and the closing hook have Vitest timeout `0`; `trialTimeoutMs` defaults to 120 seconds. Vitest's test signal reaches the case and aborts the trial on cancellation. The closing hook aborts a trial that still runs (a test that Vitest abandoned), then finishes the run.
- `describeEval` calls `declare` immediately, outside `describe`; hooks declared there apply to the whole file. Workers run files separately; use `{ dir }` for custom file reporters.
- Import the production code in a component eval, so that `vitest run --changed` selects the eval when that code changes.

## The definition form

`evalSuite(definition, options = {})` takes a `defineEval` definition and `SuiteOptions` (`name` through `sample` above, plus `concurrency` defaulting to `1`, an integer `>= 1` or `Infinity`). Policy and checks belong to the definition.

Look-ahead execution rules when `concurrency > 1`:

- Look-ahead starts with the first selected test and respects Vitest selection (`-t`, `only`), so excluded cases do not start.
- Tests report in dataset order and each case's trials run sequentially, though events across cases may interleave.
- A thrown callback or cancelled test aborts all in-flight cases.
- Ahead-started tasks cannot rely on their own test's `beforeEach`.
- A `tokenBudget` can overshoot by about one trial per concurrent case.
