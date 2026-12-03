# @trialkit/jest

Run trialkit evals as Jest tests. The [shared test form](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md#the-tests) explains cases, marks, `run`, `score`, policy, and trial outcomes.

## Install

```sh
npm install --save-dev @trialkit/jest @trialkit/core jest
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peers: `@trialkit/core` and Jest `^29.0.0 || ^30.0.0`. No other dependencies: your installed Jest is used. ESM and CommonJS builds. Jest needs your usual TypeScript transformer; the adapter needs no transformer settings.

## Example

```ts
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

- Declare at the top level and run `jest`; CommonJS can use `require('@trialkit/jest')`.
- Exports: `describeEval`, `evalSuite`, `withDefaults`, `evalMatchers`, and the types `EvalOptions`, `SuiteOptions`, `EvalIt` and `EvalTestContext`. `it.for` passes `(row, ctx)`, unlike Jest `it.each`.
- The default reporter writes `eval-results/<eval name>.<run id>.jsonl`, with every input and output: add `eval-results/` to `.gitignore`. `reporters: []` writes nothing.

## Reference

`describeEval(name, options, declare)` and `evalSuite(definition, options = {})` declare one test per case and a final `set checks` test when checks exist. See the [shared option table](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md#options-of-describeeval) and the [suite identity rules](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#adapter-reports).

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

Always `await expect(output).toPass(scorer, expected?)` inside a running `describeEval` trial. It records the same score as `score`; `.not`, outside-trial and late calls are errors. Jest consumes discarded matcher promises, so use `score` for strict await checks.

Catching an awaited `.not.toPass()` refusal does not clear the misuse: the trial stays `error`, records no score and calls no scorer.

## Jest behavior

| Feature                | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Filtering              | `jest -t <case id>` matches a regex against suite and test names joined by a space; matching the suite selects all. `it.only` and `it.skip` use Jest's modes.                                                                                                                                                                                                                                                                                                                                     |
| Output                 | `console.info` prints `<suite> > <case>: <outcome>, <counts>` once, even on retry; `--silent` hides it. Failures start `0/2 trials passed, needs 2; <last failure>`, followed by other non-passing trials and the original frame. Infrastructure errors show `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>`, the task stack and cause; misuse keeps its class, such as `TypeError`.                                                                                         |
| Skips and warnings     | Jest cannot skip a running test: skip/xfail passes it and prints `skipped (<reason>)`. Xpass passes with `console.warn`; partially skipped checks also warn, and all skipped checks pass with a note. Reporters retain true outcomes.                                                                                                                                                                                                                                                             |
| Refused                | `expect.assertions`, `expect.hasAssertions`, snapshots and detected modern fake timers end the case in `error`. A call-through spy on the real `setTimeout` is allowed, including when it is excluded from faking. A spy on a fake timeout is detected when another fake method exposes the same clock. A clock hidden everywhere else, legacy timers, or manually replacing timers while fakes are active make detection unreliable; do not use fake timers in evals. Jest has no `expect.soft`. |
| Lifecycle              | `beforeEach`/`afterEach` run once per test, so trials share state. `it.concurrent` and `it.failing` are unavailable; use `xfail`. `jest.retryTimes` reports the first result without rerunning work.                                                                                                                                                                                                                                                                                              |
| Timeout / cancellation | Eval tests and their closing hook use Jest's maximum timeout, 2147483647 ms, so `testTimeout` does not apply to them; other tests keep it. `trialTimeoutMs` limits each trial. Jest supplies no test abort signal. The closing hook aborts a trial that still runs, then finishes the run.                                                                                                                                                                                                        |
| Order / sharding       | Do not use `--randomize`: `set checks` must run last. Jest shards by file; use separate files and distinct eval names for parallel blocks, with each check and its cases together.                                                                                                                                                                                                                                                                                                                |
| Hooks                  | `describeEval` calls `declare` outside Jest `describe`; hooks there apply to the file. A failing `afterAll` fails the file, not the individual tests.                                                                                                                                                                                                                                                                                                                                             |
| Globals / workers      | Uses `@jest/globals`, including with `injectGlobals: false`. Workers have separate files; use `{ dir }` for custom file reporters.                                                                                                                                                                                                                                                                                                                                                                |

Failed or errored cases print bounded trial logs with `console.info` before the error, once even when Jest retries the test. `--silent` hides them. Passing-case logs stay in reporters and the history report.

The closing hook fails for reporter errors, early stops, cases running without any verdict, runtime-skipped partial checks, unreported failed or errored checks, or a token budget without reported tokens. If `set checks` is filtered out or interrupted before reporting a failure, the hook reports it instead. A check that skips because all its cases are `xfail` or `xpass` is not partial; a runtime skip outside its `where` does not fail the hook. Definition-case and check failures use the declaration stack.

The hook also fails for a skipped trial-rate check with an incomplete sample, even if a separate case was excluded by the runner.

Definition-form look-ahead starts with the first case. Jest's test-name pattern, including a pattern from configuration or `-t`, and focused tests disable it. When Jest's selection state is unavailable, look-ahead is also disabled. Otherwise cases may run ahead; results stay in dataset order, events may interleave, a thrown callback aborts in-flight work, and ahead-started tasks cannot rely on their test's `beforeEach`. A token budget can overshoot by about one trial per concurrent case.

Import the production code in a component eval, so that `--changedSince` and `--findRelatedTests` select the eval when that code changes.
