# @trialkit/node-test

The `node:test` adapter for trialkit. `evalSuite(definition, options)` declares one `node:test` suite for an eval: one test per case, named by the case id, and a last test, `set checks`, when the eval has set checks. A person reads the result in the test runner output. Reporters from `@trialkit/core` write the record of the run.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/node-test @trialkit/core
```

Peer: `@trialkit/core`. The package has no other peer and no runtime dependencies: `node:test` is part of Node.js. It has an ESM build and a CommonJS build. Node.js 22.12 or later (`engines.node` is `>=22.12`).

## Example

Define the eval in one file, with `defineEval` from `@trialkit/core`. Declare the suite in a test file that `node --test` finds:

```js
// capital-cities.eval.test.mjs
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/node-test';
import { capitalCities } from './capital-cities.eval.mjs';

evalSuite(capitalCities, {
  reporters: [jsonlFile({ dir: 'eval-results' })],
  trialTimeoutMs: 30_000,
});
```

Run it with `node --test`. Each case is one test. Call `evalSuite` at the top level of the test file. In a CommonJS test file, use `const { evalSuite } = require('@trialkit/node-test');`.

For TypeScript, use Node.js type stripping (on by default from Node.js 22.18; `--experimental-strip-types` in Node.js 22.12) and import with the `.ts` extension, or compile first.

## Options and results

Every trialkit adapter takes the same options and reports the same results. The [Runner adapters](../core/README.md#runner-adapters) section of the `@trialkit/core` README describes them: the options and their defaults, what each case outcome does to its test, the `set checks` test, one suite per model, and the closing hook that fails the suite when a reporter threw or the run stopped early. The type of the options is `SuiteOptions` from `@trialkit/core/adapter`. This README describes what differs in `node:test`.

## In node:test

- **Test names.** `node --test --test-name-pattern=<case id>` runs one case. The pattern is a regular expression. node:test matches it against the test name, the names of its suites, and the suite name and test name joined with a space (`outcomes flaky`). A pattern that matches the suite name runs the whole eval. A test that the pattern drops is not in the output at all: node:test does not report it as skipped.
- **Skip and warning.** A case that did not run skips its test with `t.skip(note)`. The test function goes on after it, so the adapter returns right away. A warning (an `xpass` case, or `set checks` with some checks skipped) is a diagnostic, `t.diagnostic('warning: <text>')`. It has no type: the text says `warning`.
- **Order and repeats.** The suite runs with `concurrency: false`. The tests therefore run in order, also in a suite that sets `concurrency`. node:test has no retries.
- **Timeouts.** There is no `node:test` timeout for the eval's tests. `--test-timeout` sets a timeout for every test and hook that has none, and a case runs up to `attempts + errorRetries` trials, and a reporter can upload when it closes. The adapter therefore sets the timeout of each test and of the closing hook to 2147483647 ms, the longest that `node:test` accepts. Limit each trial with `trialTimeoutMs`: core ends a trial that takes longer, after 120 seconds by default. Node.js 22.12 also applies `--test-timeout` to the whole test file. The adapter cannot change that: with an eval file, set a large value or none.
- **Cancel.** `node:test` gives each test an abort signal, `t.signal`. The adapter passes it to the case. `node:test` aborts it when it cancels the test, for example when the signal of a parent suite aborts. The running trial then ends in `error`, and the `ctx.signal` of the subject aborts. A model call that got this signal stops, and the case does not keep running in the background. The run still ends: the closing hook finishes it. Because the adapter turns the `node:test` timeout off, a cancel by a parent is the only thing that aborts the signal.
- **The closing hook.** It is an `after` hook. When it fails, `node:test` fails the suite. It fails when a reporter threw, when the run stopped early, and when cases ran but none ran to a verdict (for example, every case skipped). The tests keep their outcomes.
- **Declaration.** `evalSuite` checks the definition and the options when you call it, with the messages of `startRun`. A wrong eval fails the test file with one error, not every test with the same error.
- **Random order is not supported.** `node --test --test-randomize` shuffles the tests of a suite. (Node.js 22.12 has no such option; newer versions have it.) `node:test` has no option to keep the order of one suite. The `set checks` test ends the run, so it must run after the cases. Run eval files without `--test-randomize`.
- **Sharding.** `node --test --test-shard=<index>/<count>` runs a part of the test files. node:test shards by file, so one file with several evals runs in one shard. Together the shards report what one run reports.
- **Processes.** `node:test` runs each test file in its own process. Use `jsonlFile({ dir })`, so that each eval and each run writes its own results file.

## Node.js versions

The contract suite (`fixtures/contract`, run by `scripts/contract.mjs`) runs the same evals with `node:test` on the Node.js that runs it, and compares the outcomes with `fixtures/contract/expected.mjs`. CI runs it on Node.js 22.12 and on the current Node.js. It checks one run of all tests, a name pattern for one case, a name pattern for `set checks`, an abort run, and two shards. In the abort run, the subject aborts the suite that wraps the eval, and the case must stop with its test: the `ctx.signal` of the subject aborts because of the cancel, not because of the trial timeout.
