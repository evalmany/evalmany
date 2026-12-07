# @trialkit/node-test

Run trialkit evals as `node:test` tests. The [shared test form](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md#the-tests) explains cases, marks, `run`, `score`, policy, and trial outcomes.

## Install

```sh
npm install --save-dev @trialkit/node-test @trialkit/core
```

- **Requirements:** Node.js 22.23.4+ and TypeScript 5.4+.
- **Peers:** `@trialkit/core` only (`node:test` is built into Node.js). No other dependencies.
- **Module format:** Ships ESM and CommonJS builds.

## Example

Add an eval file such as `evals/classify.eval.test.ts`:

```ts
// evals/classify.eval.test.ts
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

Run your evals and generate a report:

```sh
node --test "evals/**/*.test.ts"
npx trialkit report eval-results --out eval-results/report.html
# Or Markdown: npx trialkit report eval-results --format markdown
```

- **TypeScript and CommonJS:** Declare evals at the top level. Node's TypeScript stripping requires `.ts` extensions on relative imports (or compile first). CommonJS files can use `require('@trialkit/node-test')`.
- **Files and `.gitignore`:** The default reporter writes `eval-results/<eval name>.<run id>.jsonl`. Add `eval-results/` to `.gitignore`, use `redact` to remove private data, or pass `reporters: []` to write nothing.
- **Exports:** `describeEval`, `evalSuite`, `withDefaults`, and types `EvalOptions`, `SuiteOptions`, `EvalIt`, `EvalTestContext`. `it.for` passes `(row, ctx)`; `node:test` has no built-in table form.

## Reference

`describeEval(name, options, declare)` and `evalSuite(definition, options = {})` declare one test per case and a final `set checks` test when checks exist. See the [shared option table](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md#options-of-describeeval) and the [suite identity rules](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#adapter-reports).

Set `concurrent: true` on `describeEval` to run its case tests together (default: `false`). They appear under a `cases` child suite. The `set checks` test runs after the child suite finishes. Do not use shared mutable fixtures in concurrent case tests.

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

In `describeEval` and `evalSuite`, `redact` is off by default. Use it to [replace private evidence before reporters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#redact-recorded-evidence).

## node:test behavior

| Feature                 | Rule                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Filtering               | `--test-name-pattern=<case id>` matches case/suite names; matching the suite selects all. `it.only` needs `--test-only`; `it.skip` uses runner skip.         |
| Output                  | Counts use `t.diagnostic` (`2/3 trials passed`). See output and error format details below.                                                                  |
| Skips and warnings      | `t.skip(note)` skips; xpass passes with `t.diagnostic('warning: ...')`; partly skipped checks also warn.                                                     |
| Snapshots / fake timers | `t.assert.snapshot` is unavailable. Do not use `mock.timers` (stops trial timeouts and is undetected). No soft assertions, assertion counts, or retries.     |
| Lifecycle               | `beforeEach`/`afterEach` run once per test, so trials share fixture state.                                                                                   |
| Timeout                 | Tests and hook use 2147483647 ms; `trialTimeoutMs` limits trials. Node 22.23.4 applies `--test-timeout` to the whole file (adapter cannot override).         |
| Cancellation            | `t.signal` cancels the case, errors the trial, and aborts task/body signals. The closing hook aborts still-running trials.                                   |
| Order / sharding        | Tests are serial unless `describeEval` opts in. Do not use `--test-randomize` (`set checks` must run last). `--test-shard` shards by file.                   |
| Hooks / processes       | `declare` runs outside `describe`, so hooks apply to the file. `after` fails the suite. Files run in separate processes; use `{ dir }` for custom reporters. |

**Output details:**

- Failures start with `0/2 trials passed, needs 2; <last failure>`, followed by other non-passing trials and assertion details.
- Infrastructure errors print `InfrastructureError: 0/0 trials passed, 1 error, needs 2; <reason>` with task stack and cause; misuse keeps its class (such as `TypeError`).
- Failed or errored cases print bounded trial logs via `t.diagnostic` before the error; passing-case logs stay in reporters and history.

**The closing hook fails the suite when:**

- A reporter errors, the run hits an early-stop guard, or cases ran without a verdict.
- Set checks fail or error without being reported, or `set checks` is filtered out or interrupted before reporting a failure.
- A check is partial due to a runtime skip (an `xfail`/`xpass`-only check is not partial; a runtime skip outside a check's `where` does not fail the hook).
- A trial-rate check skips with an incomplete sample, even if the runner excluded a separate case.
- A `tokenBudget` is configured, but no tokens were reported.

Definition-case and check failures use the declaration stack.

**CI and exit status:**

- Run `node --test` with default process isolation and without name or skip filters so `set checks` stays selected (a filter can match zero cases without failing).
- On Node.js 22.23.4, a failed suite hook or native `describe` collection error can exit `0` when no individual test fails (even without a filter).
- Node.js 24.23.0 and 26.14.0 exit `1` for both failures in unfiltered, name-filtered, and skip-filtered runs; use one if CI relies on exit status.
- `trialkit compare --fail-on-regression` is a regression gate, not a runner substitute (it does not fail a check that failed in both runs).
- `node:test` has no built-in change selection.

**Look-ahead and isolation (`evalSuite` with `concurrency > 1`):**

- Look-ahead starts with the first case.
- CLI `--test-name-pattern` and `--test-skip-pattern` disable it (programmatic `run()` forwards those patterns to child processes under default isolation).
- Filters in `NODE_OPTIONS` are not exposed by a public non-environment API, so pass filters on the CLI or set `concurrency: 1`.
- With `isolation: 'none'`, selected test names are not public, so set `concurrency: 1`. On Node.js 22.23.4, `isolation: 'none'` can also ignore a file-load error after tests are declared; use default process isolation in CI.
- When active, results stay in dataset order, events may interleave, a thrown callback or cancellation aborts in-flight work, and ahead-started tasks cannot rely on their test's `beforeEach`.
- A `tokenBudget` can overshoot by about one trial per concurrent case.
