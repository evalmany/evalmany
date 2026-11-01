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

## Options and results

Every trialkit adapter takes the same options and reports the same results. The [Runner adapters](../core/README.md#runner-adapters) section of the `@trialkit/core` README describes them: the options and their defaults, what each case outcome does to its test, the `set checks` test, one suite per model, and the closing hook that fails the suite when a reporter threw or the run stopped early. The type of the options is `SuiteOptions` from `@trialkit/core/adapter`. This README describes what differs in Vitest.

## In Vitest

- **Test names.** A test is named `<suite name> > <case id>`. `vitest run -t <case id>` runs one case. A pattern that spans the suite name and the case id differs between versions: Vitest 4 joins them with a space, and Vitest 5 with `' > '`. Use the case id alone.
- **Skip and warning.** A case that did not run skips its test with `ctx.skip(note)`. A warning (an `xpass` case, or `set checks` with some checks skipped) is an annotation, `ctx.annotate(text, 'warning')`.
- **Order and repeats.** The suite runs with the Vitest options `concurrent: false`, `shuffle: false`, `retry: 0` and `repeats: 0`. The tests therefore run in order, also with `--sequence.concurrent` or `--sequence.shuffle`, and Vitest does not retry a case. The trial policy of the eval owns the repeats.
- **Timeouts.** There is no Vitest timeout by default. The adapter sets the timeout of each test and of the closing hook to `0`. A case runs up to `attempts + errorRetries` trials, and a reporter can upload when it closes. The default `testTimeout` of Vitest (5 s) would stop a model call. Limit each trial with `trialTimeoutMs`: core ends a trial that takes longer, after 120 seconds by default.
- **Cancel.** Vitest gives each test an abort signal, `ctx.signal`. The adapter passes it to the case. Vitest aborts it when it cancels the run, for example when a person presses Ctrl+C. The running trial then ends in `error`, and the `ctx.signal` of the subject aborts. A model call that got this signal stops, and the case does not keep running in the background. Vitest decides what it reports for the cancelled test. The run still ends: the closing hook finishes it, and the reporters get a complete record in which the case has the outcome `error`. Because the adapter turns the Vitest timeout off, a cancel is the only thing that aborts the signal.
- **The closing hook.** It is an `afterAll` hook. When it fails, Vitest fails the suite. It fails when a reporter threw, when the run stopped early, and when cases ran but none ran to a verdict (for example, every case skipped). The tests keep their outcomes.
- **Declaration.** `evalSuite` checks the definition and the options when you call it, with the messages of `startRun`. A wrong eval fails the test file with one error, not every test with the same error.
- **Workers.** Vitest runs test files in separate workers. Use `jsonlFile({ dir })`, so that each eval and each run writes its own results file.

## Vitest 4 and 5

- One package supports both. The contract suite runs the same evals in workspaces at Vitest 4.0.0, Vitest 5.0.0 and the latest Vitest 5. `fixtures/contract/expected.mjs` lists the outcomes that every version must report.
- The adapter imports only from `vitest`: `describe`, `test` and `afterAll`, and the `skip` and `annotate` methods and the `signal` of the test context. These have the same signatures in both versions. The declarations of the package do not reference Vitest types.
- The contract suite also cancels a run in each version, and checks that the abort signal of the test stops the running case. It also runs in a vm context (`--pool=vmThreads`), where `fetch().json()` returns objects of another realm.
