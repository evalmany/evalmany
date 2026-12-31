// The module wrapper of Jest declares `jest`, so the runner's object has another name here.
const { afterEach, beforeEach, describe, expect, jest: runner, test } = require('@jest/globals');
const { describeEval, evalMatchers } = require('@evalmany/jest');
const { matchers, suites } = require('../definitions.ts');

expect.extend(matchers);
suites.form(describeEval, expect);
suites.formIdentity(describeEval, expect);
expect.extend(evalMatchers);
suites.matchers(describeEval, expect, test);
// Jest has `expect.assertions`, inline snapshots and fake timers, which the adapter refuses, and no
// `expect.soft`.
suites.refusals(describeEval, expect, {
  inlineSnapshot: true,
  // Jest 29.0 cannot replace Node 22's read-only performance object.
  fakeTimers: () => runner.useFakeTimers({ doNotFake: ['performance'] }),
  spyTimer: () => runner.spyOn(globalThis, 'setTimeout'),
  spyRealTimerWithOtherFakes: () => {
    runner.useFakeTimers({ doNotFake: ['performance', 'setTimeout', 'clearTimeout'] });
    runner.spyOn(globalThis, 'setTimeout');
  },
  spyFakeTimer: () => {
    runner.useFakeTimers({ doNotFake: ['performance'] });
    runner.spyOn(globalThis, 'setTimeout');
  },
  legacyTimers: () => runner.useFakeTimers({ legacyFakeTimers: true }),
  realTimers: () => runner.useRealTimers(),
});
describe('timers', () => {
  let first = true;
  beforeEach(() => {
    if (first) runner.useFakeTimers({ doNotFake: ['performance'] });
    else runner.useRealTimers();
    first = false;
  });
  suites.fakeStart(describeEval, expect);
});
// The test of fake timers leaves them on: the next test runs on real timers again.
afterEach(() => {
  runner.restoreAllMocks();
  runner.useRealTimers();
});
