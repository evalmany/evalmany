# @trialkit/vitest

The Vitest adapter for trialkit. `evalSuite(definition, options)` declares one Vitest suite for an eval: one test per case, named by the case id, and a last test, `set checks`, when the eval has set checks. A person reads the result in the Vitest output. Reporters from `@trialkit/core` write the record of the run.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/vitest @trialkit/core vitest
```

Peers: `@trialkit/core` and `vitest` (`^4.0.0 || ^5.0.0`). The package has no runtime dependencies. It is ESM only. Node.js 22.12 or later (`engines.node` is `>=22.12`). Vitest 5 needs Node.js 22.12 or later and `vite` as a peer. The adapter adds neither: they are part of your runner setup.

## Example

Define the eval in one file, with `defineEval` from `@trialkit/core`. Declare the suite in a test file that Vitest finds:

```ts
// capital-cities.eval.test.ts
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/vitest';
import { capitalCities } from './capital-cities.eval';

evalSuite(capitalCities, {
  reporters: [jsonlFile({ dir: 'eval-results' })],
  trialTimeoutMs: 30_000,
});
```

Run it with `vitest run`. Each case is one test. Call `evalSuite` at the top level of the test file.

## API

### `evalSuite(definition, options?)`

Declares the suite with `describe` and returns nothing. The first test that runs calls `startRun` from `@trialkit/core`. Each case test calls `run.runCase` and maps the outcome (see [Outcome mapping](#outcome-mapping)). The `set checks` test calls `run.finish()`. If the definition or the options are invalid (for example, an eval has no scorer, or a dataset holds a value that is not JSON), `startRun` throws, and every test of the suite fails with that error.

The test names are `<suite name> > <case id>`. The suite name is the eval name, unless you set the `name` option.

### Options

All options are optional.

| Option           | Meaning                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `reporters`      | `Reporter[]` from `@trialkit/core`. They receive the events of the run.                                                       |
| `trialTimeoutMs` | Aborts a trial that takes longer. The trial ends in `error`. An integer from 1 to 2147483647.                                 |
| `labels`         | Free-form labels for the run, for example the git commit or the model.                                                        |
| `partialChecks`  | `'skip'` (default) or `'fail'`: the outcome of a set check when some of its cases did not run.                                |
| `tokenBudget`    | Stops the run when its trials have used this many tokens. The cases without a verdict skip. A positive integer.               |
| `filter`         | `(evalCase) => boolean`. A case that does not match skips with the reason `filtered out`.                                     |
| `errorOutcome`   | `'fail'` (default) or `'skip'`: what an `error` case does to its test.                                                        |
| `testTimeoutMs`  | The Vitest timeout, in ms, for each test of the suite and for the hook that closes the reporters. Default: no Vitest timeout. |
| `name`           | The suite name. Default: the eval name.                                                                                       |

`reporters`, `trialTimeoutMs`, `labels`, `partialChecks`, `tokenBudget` and `filter` are the options of the same name in `StartRunOptions` of `@trialkit/core`. The core README describes them in full. `concurrency` does not exist here: the cases of a suite run one after another.

The suite runs with the Vitest options `concurrent: false`, `shuffle: false`, `retry: 0` and `repeats: 0`. The tests therefore run in order, also with `--sequence.concurrent` or `--sequence.shuffle`, and Vitest does not retry a case. The trial policy of the eval owns the repeats.

### Outcome mapping

Each case test maps the case outcome of `@trialkit/core`:

| Case outcome | The test                                                                                                                                                                                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pass`       | passes.                                                                                                                                                                                                                                                                                                       |
| `fail`       | throws an error. The message is the case reason, then one line for each failing score (`trial <n>: <scorer>: <reason>`) and each trial error.                                                                                                                                                                 |
| `error`      | throws an infrastructure error (`isInfrastructureError` is `true`). The message is the case reason. When the last trial error has a stack or a cause, they follow after a blank line: the stack, then a `Caused by:` line for each cause. With `errorOutcome: 'skip'`, the test skips with `error: <reason>`. |
| `skip`       | skips, with the case reason.                                                                                                                                                                                                                                                                                  |
| `xfail`      | skips, with `xfail: <reason>`.                                                                                                                                                                                                                                                                                |
| `xpass`      | passes, with a warning annotation. The annotation is the case reason: the case is marked `xfail` but passed.                                                                                                                                                                                                  |

The stack in the `error` message points at the `throw` in the subject, so the code frame of Vitest shows the real cause, not the adapter.

### The `set checks` test

The adapter adds the last test of the suite, named `set checks`, when the eval has `checks`. It calls `run.finish()`, which evaluates the set checks, and maps their outcomes:

- It fails when a check ended in `fail` or `error`. The message is `<k> of <n> set checks failed`, then one line for each check: its mark, name, outcome and reason.
- It skips when every check skipped.
- It passes when no check failed. When some checks skipped (some of their cases did not run), it passes with a warning annotation that lists them.

### `-t`: run one case

`vitest run -t <case id>` runs one case. The other cases do not run, so a check that covers one of them ends in `skip` with the reason `partial: <k> of <n> cases ran`. The `set checks` test skips when every check skipped. When only some checks skipped, it passes with a warning that lists them. With `partialChecks: 'fail'`, a partial check fails instead. `-t "set checks"` alone runs no case, so every check that covers cases is partial.

### One suite per model

`name` makes the suite name unique, so one file can run the same eval more than once, for example once for each model. Each `evalSuite` call has its own run. The suites of one file run one after another. Set `labels` so that the reports can group the runs:

```ts
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/vitest';
import { triageEval } from './triage.eval';

const results = jsonlFile({ dir: 'eval-results' });

for (const model of ['openai:gpt-5-mini', 'openai:gpt-5']) {
  evalSuite(triageEval(model), {
    name: `triage [${model}]`,
    labels: { model },
    reporters: [results],
  });
}
```

One `jsonlFile` reporter can serve all the suites: it writes one file for each run. For a wide comparison of many models, call `runEval` with `concurrency` instead, and let Vitest gate only the model that you ship.

### Timeouts

There is no Vitest timeout by default. The adapter sets the timeout of each test and of the closing hook to `0`. A case runs up to `attempts + errorRetries` trials, and a reporter can upload when it closes. The default `testTimeout` of Vitest (5 s) would stop a model call. Limit each trial with `trialTimeoutMs`. Set `testTimeoutMs` only as a last guard.

### Reporters and the closing hook

The adapter sends events to your reporters. It does not send them through Vitest hooks, and it prints nothing. A hook after the suite (`afterAll`) finishes the run and closes the reporters. When a reporter threw, that hook fails with one line, `reporter error: <name>: <message>`, for each error. The suite then fails, so CI notices a missing record. The tests keep their outcomes. When the run did not start, the tests already reported the error, and the hook does nothing.

Vitest runs test files in separate workers. Use `jsonlFile({ dir })` so that each eval and each run writes its own results file.

## Vitest 4 and 5

- One package supports both. The contract suite runs the same evals in workspaces at Vitest 4.0.0, Vitest 5.0.0 and the latest Vitest 5. `fixtures/contract/expected.mjs` lists the outcomes that every version must report.
- The adapter imports only from `vitest`: `describe`, `test` and `afterAll`, and the `skip` and `annotate` methods of the test context. These have the same signatures in both versions. The declarations of the package do not reference Vitest types.
- `-t <case id>` selects a case in both versions. A pattern that spans the suite name and the case id differs: Vitest 4 joins them with a space, Vitest 5 with `' > '`.
