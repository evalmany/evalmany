# @trialkit/node-test

Run trialkit evals as `node:test` tests. The [shared test form](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md#the-tests) explains cases, marks, `run`, `score`, policy, and trial outcomes.

## Install

```sh
npm install --save-dev @trialkit/node-test @trialkit/core
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peer: `@trialkit/core`; no other dependencies (`node:test` is part of Node.js). ESM and CommonJS builds.

## Example

```ts
import assert from 'node:assert/strict';
import { describeEval } from '@trialkit/node-test';

// Your app's own function. This stub keeps the example runnable: call your model here.
const classify = (ticket: string): string => (/charge|refund/i.test(ticket) ? 'billing' : 'other');

describeEval(
  'classify',
  { task: classify, trials: 3, verdict: 'majority', earlyStop: false, labels: { model: 'stub' } },
  (it) => {
    it('billing', { tags: ['regression'] }, async ({ run }) => {
      assert.equal(await run('I was charged twice.'), 'billing');
    });
  },
);
```

- Declare at the top level and run `node --test`. Node's TypeScript stripping needs `.ts` relative imports; alternatively compile first. CommonJS can use `require('@trialkit/node-test')`.
- Exports: `describeEval`, `evalSuite`, `withDefaults`, and the types `EvalOptions`, `SuiteOptions`, `EvalIt` and `EvalTestContext`. `it.for` passes `(row, ctx)`; `node:test` has no table form.
- The default reporter writes `eval-results/<eval name>.<run id>.jsonl`, with every input and output: add `eval-results/` to `.gitignore`. `reporters: []` writes nothing.

## Reference

`describeEval(name, options, declare)` and `evalSuite(definition, options = {})` declare one test per case and a final `set checks` test when checks exist. See the [shared option table](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md#options-of-describeeval) and the [suite identity rules](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#adapter-reports).

### Shared trial policy

A `describeEval` call already shares its options with every test in that block. For several blocks or definition suites, export bound functions from a module such as `evals/trialkit.ts` and import them in your eval files:

```ts
import { withDefaults } from '@trialkit/node-test';

export const { describeEval, evalSuite } = withDefaults({
  trials: 10,
  verdict: 'majority',
  earlyStop: true,
});
```

`withDefaults` validates only the trial policy (`trials`, `verdict`, `earlyStop`, `errorRetries`). Non-null values on the call or definition override individual fields. Missing, `undefined` or `null` values keep the shared value, or the usual default (`1`, `'all'`, `true`, `0`) if none was shared.

## node:test behavior

| Feature                 | Rule                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Filtering               | `--test-name-pattern=<case id>` matches a regex against case and suite names; matching the suite selects all. Excluded tests do not appear. `it.only` requires `--test-only`; `it.skip` uses the runner skip option.                                                                                                                                                                                         |
| Output                  | Counts are `t.diagnostic` messages (`2/3 trials passed`); spec prints them under the test, TAP as comments. Failures start `0/2 trials passed, needs 2; <last failure>`, followed by other non-passing trials and assertion details. Infrastructure errors show `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>`, the task stack and cause; misuse keeps its class, such as `TypeError`. |
| Skips and warnings      | `t.skip(note)` skips; xpass passes with `t.diagnostic('warning: ...')`; partly skipped checks also warn.                                                                                                                                                                                                                                                                                                     |
| Snapshots / fake timers | `t.assert.snapshot` is unavailable in an eval body. Do not use `mock.timers`: it stops trial timeouts and is not detected. There are no soft assertions, assertion counts, or retries.                                                                                                                                                                                                                       |
| Lifecycle               | `beforeEach`/`afterEach` run once per test, so trials share state. Concurrent runner tests are unsupported; `evalSuite` concurrency runs cases, not tests.                                                                                                                                                                                                                                                   |
| Timeout                 | Tests and the closing hook use the maximum timeout, 2147483647 ms; `trialTimeoutMs` limits each trial. Node 22.23.4 also applies `--test-timeout` to the whole file, which the adapter cannot override: use a large value or omit it.                                                                                                                                                                        |
| Cancellation            | The runner's `t.signal` reaches the case; cancellation errors the trial and aborts the task and body signal. The closing hook aborts a trial that still runs, then finishes the run.                                                                                                                                                                                                                         |
| Order / sharding        | Tests use `concurrency: false`; do not use `--test-randomize` because `set checks` must run last. `--test-shard` shards by file; keep each check and its cases together.                                                                                                                                                                                                                                     |
| Hooks / processes       | `declare` runs outside `describe`, so hooks there apply to the file. The `after` hook fails the suite, not individual tests. Files run in separate processes; use `{ dir }` for custom file reporters.                                                                                                                                                                                                       |

Failed or errored cases show bounded trial logs with `t.diagnostic` before the error. Passing-case logs stay in reporters and the history report.

The closing hook fails for reporter errors, early stops, cases running without any verdict, runtime-skipped partial checks, unreported failed or errored checks, or a token budget without reported tokens. If `set checks` is filtered out or interrupted before reporting a failure, the hook reports it instead. A check that skips because all its cases are `xfail` or `xpass` is not partial; a runtime skip outside its `where` does not fail the hook. Definition-case and check failures use the declaration stack.

In CI, run `node --test` with default process isolation and without name or skip filters. This keeps the native `set checks` test selected. A filter can select no eval cases without failing the run.

Node.js 22.23.4 can report a failed suite hook or a native `describe` collection error but exit 0 if no individual test fails. A hook failure can do this even without a filter. Node.js 24.23.0 and 26.14.0 exited 1 for both failures in unfiltered, name-filtered and skip-filtered runs. Use a Node.js release that reports these failures in its exit status if CI relies on that status.

`trialkit compare --fail-on-regression` is a regression gate, not a substitute for the runner. It does not fail a check that failed in both runs.

The hook also fails for a skipped trial-rate check with an incomplete sample, even if a separate case was excluded by the runner.

Definition-form look-ahead starts with the first case. CLI `--test-name-pattern` and `--test-skip-pattern` disable it, so excluded cases do not run. Programmatic `run()` forwards its name and skip patterns to child processes with the default isolation. With `isolation: 'none'`, selected test names are not public, so look-ahead can start cases the runner does not report; use `concurrency: 1` there. Otherwise cases may run ahead; results stay in dataset order, events may interleave, a thrown callback or cancellation aborts in-flight work, and ahead-started tasks cannot rely on their test's `beforeEach`. A token budget can overshoot by about one trial per concurrent case.

On Node.js 22.23.4, `isolation: 'none'` can ignore a file-load error if the file already declared some tests. Use default process isolation in CI to catch errors like duplicate suite declarations.

Filters supplied through `NODE_OPTIONS` are not exposed by a public non-environment API, so the adapter cannot exclude them from look-ahead; pass filters on the command line or use `concurrency: 1`.

node:test has no built-in change selection.
