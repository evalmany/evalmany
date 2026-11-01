// The module wrapper of Jest declares `jest`, so the runner's object has another name here.
const { afterEach, expect, jest: runner } = require('@jest/globals');
const { describeEval } = require('@trialkit/jest');
const { matchers, suites } = require('../definitions.ts');

expect.extend(matchers);
suites.form(describeEval, expect);
// Jest has `expect.assertions`, inline snapshots and fake timers, which the adapter refuses, and no
// `expect.soft`.
suites.refusals(describeEval, expect, {
  inlineSnapshot: true,
  fakeTimers: () => runner.useFakeTimers(),
});
// The test of fake timers leaves them on: the next test runs on real timers again.
afterEach(() => {
  runner.useRealTimers();
});
