import { describeEval, evalMatchers } from '@trialkit/vitest';
import { afterEach, expect, test, vi } from 'vitest';
import { matchers, suites } from '../definitions.js';

expect.extend(matchers);
suites.form(describeEval, expect);
suites.formIdentity(describeEval, expect);
expect.extend(evalMatchers);
suites.matchers(describeEval, expect, test);
// Vitest has `expect.soft`, `expect.assertions`, inline snapshots and fake timers, which the
// adapter refuses.
suites.refusals(describeEval, expect, {
  inlineSnapshot: true,
  fakeTimers: () => vi.useFakeTimers(),
  spyTimer: () => vi.spyOn(globalThis, 'setTimeout'),
  spyRealTimerWithOtherFakes: () => {
    vi.useFakeTimers({ toFake: ['setInterval'] });
    vi.spyOn(globalThis, 'setTimeout');
  },
  spyFakeTimer: () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'setTimeout');
  },
});
// The test of fake timers leaves them on: the next test runs on real timers again.
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
