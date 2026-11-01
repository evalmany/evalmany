# @trialkit/jest

The Jest adapter for trialkit. `evalSuite(definition, options)` declares one Jest suite for an eval: one test per case, named by the case id, and a last test, `set checks`, when the eval has set checks. A person reads the result in the Jest output. Reporters from `@trialkit/core` write the record of the run.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/jest @trialkit/core jest
```

Peers: `@trialkit/core` and `jest` (`^29.0.0 || ^30.0.0`). The package has no runtime dependencies. It has a CommonJS build, which Jest loads in a CommonJS project, and an ESM build. Node.js 22.12 or later (`engines.node` is `>=22.12`). Jest runs TypeScript test files with your transformer (`@swc/jest`, `babel-jest` with a TypeScript preset, or `ts-jest`): the adapter needs no setting for it.

## Example

Define the eval in one file, with `defineEval` from `@trialkit/core`. Declare the suite in a test file that Jest finds:

```ts
// capital-cities.eval.test.ts
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/jest';
import { capitalCities } from './capital-cities.eval';

evalSuite(capitalCities, {
  reporters: [jsonlFile({ dir: 'eval-results' })],
  trialTimeoutMs: 30_000,
});
```

In a CommonJS test file, use `const { evalSuite } = require('@trialkit/jest');`. Run it with `jest`. Each case is one test. Call `evalSuite` at the top level of the test file.

## Options and results

Every trialkit adapter takes the same options and reports the same results. The [Runner adapters](../core/README.md#runner-adapters) section of the `@trialkit/core` README describes them: the options and their defaults, what each case outcome does to its test, the `set checks` test, one suite per model, and the closing hook that fails the suite when a reporter threw or the run stopped early. The type of the options is `SuiteOptions` from `@trialkit/core/adapter`. This README describes what differs in Jest.

## In Jest

- **Globals.** The adapter takes `describe`, `test` and `afterAll` from `@jest/globals`, so it also works with the Jest option `injectGlobals: false`.
- **Test names.** `jest -t <case id>` runs one case. The pattern is a regular expression. Jest matches it against the names of the suites and the test name, joined with a space (`outcomes flaky`). A pattern that matches the suite name runs the whole eval. Jest reports the tests that the pattern drops as skipped.
- **Skip and warning.** Jest cannot skip a test that is running, and a test has no annotations. A case that did not run to a verdict therefore passes its test, and the adapter prints one line with `console.info` (a note: `<suite name> > <case id>: skipped (<reason>)`) or `console.warn` (a warning: `<suite name> > <case id>: <text>`). `set checks` does the same: it passes with a note when every check skipped, and with a warning when only some did. Jest shows the line with the test file, and `--silent` hides it. The reporters of the run still record the true outcome, so use `consoleReporter()` from `@trialkit/core` to see it in the Jest output.
- **Timeouts.** There is no Jest timeout for the eval's tests. A case runs up to `attempts + errorRetries` trials, and a reporter can upload when it closes. The default `testTimeout` of Jest (5 s) would stop a model call, and `0` would mean that default. The adapter therefore sets the timeout of each test and of the closing hook to 2147483647 ms, the longest that Jest accepts. Limit each trial with `trialTimeoutMs`: core ends a trial that takes longer, after 120 seconds by default.
- **Cancel.** A Jest test has no abort signal, so the adapter runs the case without one. The adapter turns the Jest timeout off, and Jest has no other way to end a test that is running, so the trial timeout is the one limit on a case.
- **Fake timers.** Do not use Jest fake timers (`fakeTimers` in the Jest config, or `jest.useFakeTimers()`) in an eval file. They stop the timers of the run, so a trial that hangs never times out, and the test has no Jest timeout either.
- **The closing hook.** It is an `afterAll` hook. Jest does not attach an `afterAll` error to a suite, so when the hook fails, Jest fails the test file (`Test suite failed to run`). It fails when a reporter threw, when the run stopped early, and when cases ran but none ran to a verdict (for example, every case skipped). The tests keep their outcomes.
- **Declaration.** `evalSuite` checks the definition and the options when you call it, with the messages of `startRun`. A wrong eval fails the test file (`Test suite failed to run`) with one error, not every test with the same error.
- **Retries.** `jest.retryTimes(n)` runs a failed test again, and the adapter cannot turn it off. A case runs only once, so a retry of an eval test reports the first result again and runs nothing.
- **Order.** Jest runs the tests of a file in order, unless a test is `test.concurrent`, and the adapter never makes one.
- **Random order is not supported.** `jest --randomize` (and the `randomize` option) shuffles the tests of a suite, and Jest has no option to keep the order of one suite. The `set checks` test ends the run, so it must run after the cases. Run eval files without `--randomize`, for example in their own Jest project.
- **Sharding.** `jest --shard=<index>/<count>` runs a part of the test files. Jest shards by file, so one file with several evals runs in one shard. Together the shards report what one run reports.
- **Workers.** Jest runs test files in separate workers. Use `jsonlFile({ dir })`, so that each eval and each run writes its own results file.
- **Objects of another realm.** Jest runs each test file in its own vm context, so the result of `fetch(...).json()` is an object of another realm. `@trialkit/core` accepts it as a plain object.

## Jest versions

The contract suite (`fixtures/contract`, run by `scripts/contract.mjs`) runs the same evals in workspaces with Jest 29 (29.7.0) and Jest 30 (30.5.2), and compares the outcomes with `fixtures/contract/expected.mjs`. Each workspace runs the suite in these ways: all tests, a name pattern for one case, a name pattern for `set checks`, with `jest.retryTimes(2)`, with `injectGlobals: false`, and in two shards. The test files are CommonJS, and Jest runs them in one process. Jest 29 and Jest 30 report the same outcomes. There is no abort run: a Jest test has no abort signal.
