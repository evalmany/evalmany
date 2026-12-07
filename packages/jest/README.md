# @trialkit/jest

Run trialkit evals as Jest tests. The [shared test form](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md#the-tests) explains cases, marks, `run`, `score`, policy, and trial outcomes.

## Install

```sh
npm install --save-dev @trialkit/jest @trialkit/core jest
```

- **Requirements:** Node.js 22.23.4+ and TypeScript 5.4+.
- **Peers:** `@trialkit/core` and Jest `^29.0.0 || ^30.0.0`. No other dependencies.
- **Module format and transforms:** Ships ESM and CommonJS builds. Keep your usual TypeScript transformer; the adapter needs no extra transformer settings.

## Example

Add an eval file such as `evals/classify.eval.test.ts`:

```ts
// evals/classify.eval.test.ts
import { expect } from '@jest/globals';
import { describeEval } from '@trialkit/jest';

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

Run your evals and generate a report:

```sh
npx jest evals
# ESM projects: node --experimental-vm-modules ./node_modules/jest/bin/jest.js evals
npx trialkit report eval-results --out eval-results/report.html
# Or Markdown: npx trialkit report eval-results --format markdown
```

- **Files and `.gitignore`:** Declare evals at the top level. The default reporter writes `eval-results/<eval name>.<run id>.jsonl`. Add `eval-results/` to `.gitignore`, use `redact` to remove private data, or pass `reporters: []` to write nothing.
- **CommonJS and exports:** CommonJS files can use `require('@trialkit/jest')`. Exports: `describeEval`, `evalSuite`, `withDefaults`, `evalMatchers`, and types `EvalOptions`, `SuiteOptions`, `EvalIt`, `EvalTestContext`. `it.for` passes `(row, ctx)`, unlike Jest `it.each`.

## Reference

`describeEval(name, options, declare)` and `evalSuite(definition, options = {})` declare one test per case and a final `set checks` test when checks exist. See the [shared option table](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md#options-of-describeeval) and the [suite identity rules](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#adapter-reports).

`describeEval` runs tests serially. It refuses `concurrent: true` because Jest shares `expect` state across concurrent tests. Omit the option or set it to `false` (the default).

### Shared trial policy

A `describeEval` call already shares its options with every test in that block. For several blocks or definition suites, export bound functions from a module such as `evals/trialkit.ts` and import them in your eval files:

```ts
import { withDefaults } from '@trialkit/jest';

export const { describeEval, evalSuite } = withDefaults({
  trials: 10,
  verdict: 'majority',
  earlyStop: true,
});
```

`withDefaults` validates only the trial policy (`trials`, `verdict`, `earlyStop`, `errorRetries`). Non-null values on the call or definition override individual fields. Missing, `undefined` or `null` values keep the shared value, or the usual default (`1`, `'all'`, `true`, `0`) if none was shared.

In `describeEval` and `evalSuite`, `redact` is off by default. Use it to [replace private evidence before reporters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#redact-recorded-evidence).

### Optional `toPass` matcher

Register `expect.extend(evalMatchers)` with `expect` from `@jest/globals`. The adapter does not augment types; include this declaration in `tsconfig.json`:

```ts
import type { Scorer } from '@trialkit/core';
declare module 'expect' {
  interface Matchers<R extends void | Promise<void>, T = unknown> {
    toPass<I, O, E>(scorer: Scorer<I, O, E>, expected?: E): Promise<void>;
  }
}
```

Vitest uses its own `vitest` module augmentation, which differs between versions 4 and 5; see the [Vitest matcher declaration](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md#optional-topass-matcher).

- Always `await expect(output).toPass(scorer, expected?)` inside a running `describeEval` trial.
- Records the same score as `score`; `.not`, outside-trial calls, and late calls are errors.
- Jest consumes discarded matcher promises, so use `score` for strict await checks.
- Catching an awaited `.not.toPass()` refusal does not clear the misuse: the trial stays `error`, records no score, and calls no scorer.

## Jest behavior

| Feature                | Rule                                                                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Filtering              | `jest -t <case id>` matches suite + space + test name; matching the suite selects all. `it.only` and `it.skip` use Jest modes.                |
| Output                 | `console.info` prints `<suite> > <case>: <outcome>, <counts>` once (`--silent` hides it). See output details below.                           |
| Skips and warnings     | Jest cannot skip a running test: skip/xfail passes with `skipped (<reason>)`. Xpass and partial checks call `console.warn`.                   |
| Refused                | `expect.assertions`, `expect.hasAssertions`, snapshots, and detected modern fake timers end the case in `error`. No `expect.soft`.            |
| Lifecycle              | `beforeEach`/`afterEach` run once per test. `it.concurrent` and `it.failing` are unavailable; `jest.retryTimes` does not rerun trials.        |
| Timeout / cancellation | Tests and hook use 2147483647 ms (`testTimeout` ignored; `trialTimeoutMs` limits trials). No runner abort signal; hook aborts running trials. |
| Order / sharding       | Do not use `--randomize` (`set checks` must run last). Jest shards by file: keep checks and their cases in the same file.                     |
| Hooks                  | `describeEval` calls `declare` outside `describe`, so hooks apply to the file. A failing `afterAll` fails the file.                           |
| Globals / workers      | Uses `@jest/globals` (even with `injectGlobals: false`). Workers run separate files; use `{ dir }` for custom file reporters.                 |

**Output and skips:**

- Failures start with `0/2 trials passed, needs 2; <last failure>`, then other non-passing trials and the original frame.
- Infrastructure errors print `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>` with the task stack and cause; misuse keeps its class (such as `TypeError`).
- Failed or errored cases print bounded trial logs via `console.info` once before the error (`--silent` hides them); passing-case logs stay in reporters and history.
- All-skipped checks pass with a note in Jest; reporters retain the true outcomes.

**Fake timers:**

- Do not use fake timers in evals.
- A call-through spy on real `setTimeout` is allowed, including when excluded from faking.
- A spy on a fake `setTimeout` is detected when another fake method exposes the same clock; hidden clocks, legacy timers, or manual timer replacement make detection unreliable.

**The closing hook fails the suite when:**

- A reporter errors, the run hits an early-stop guard, or cases ran without a verdict.
- Set checks fail or error without being reported, or `set checks` is filtered out or interrupted before reporting a failure.
- A check is partial due to a runtime skip (an `xfail`/`xpass`-only check is not partial; a runtime skip outside a check's `where` does not fail the hook).
- A trial-rate check skips with an incomplete sample, even if the runner excluded a separate case.
- A `tokenBudget` is configured, but no tokens were reported.

Definition-case and check failures use the declaration stack.

**Look-ahead execution rules (`evalSuite` with `concurrency > 1`):**

- Look-ahead starts with the first case.
- A Jest test-name pattern (in config or `-t`), focused tests, or unavailable selection state disables look-ahead.
- Otherwise cases may run ahead: results stay in dataset order, events may interleave, a thrown callback aborts in-flight work, and ahead-started tasks cannot rely on their test's `beforeEach`.
- A `tokenBudget` can overshoot by about one trial per concurrent case.

Import production code in component evals so `--changedSince` and `--findRelatedTests` select the eval when that code changes.
