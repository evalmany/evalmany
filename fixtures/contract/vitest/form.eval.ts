import { describeEval } from '@trialkit/vitest';
import { afterEach, expect, vi } from 'vitest';
import { matchers, suites } from '../definitions.js';

expect.extend(matchers);
suites.form(describeEval, expect);
// Vitest has `expect.soft`, `expect.assertions`, inline snapshots and fake timers, which the
// adapter refuses.
suites.refusals(describeEval, expect, {
  inlineSnapshot: true,
  fakeTimers: () => vi.useFakeTimers(),
});
// The test of fake timers leaves them on: the next test runs on real timers again.
afterEach(() => {
  vi.useRealTimers();
});
