import { after, describe, type TestContext, test } from 'node:test';
import type { EvalDefinition } from '@trialkit/core';
import { createSuite, type SuiteOptions, type TestReport } from '@trialkit/core/adapter';

/** The parts of the node:test context that the adapter uses. */
type TestNotes = Pick<TestContext, 'skip' | 'diagnostic'>;

/**
 * node:test has no default timeout, but `--test-timeout` sets one for every test and hook that
 * does not set its own. A case runs up to `attempts + errorRetries` trials, and a reporter may
 * upload when it closes, so the eval's tests and its closing hook turn that timeout off: the
 * longest timer that node:test accepts. Bound each trial with `trialTimeoutMs` instead.
 */
const NO_TIMEOUT = 2 ** 31 - 1;

/**
 * Declares a node:test suite for the eval: one test per case, named by the case id, and a last
 * test, `set checks`, when the eval has set checks. Call it at the top level of a test file. The
 * tests run in order: `set checks` ends the run, so do not randomize the order.
 */
export function evalSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options?: SuiteOptions,
): void {
  const suite = createSuite(definition, options);
  // `concurrency: false` keeps the tests in order, also inside a suite that sets `concurrency`.
  describe(suite.name, { concurrency: false }, () => {
    for (const { name, run } of suite.tests) {
      // node:test aborts the signal when it cancels the test: the case then stops its work.
      test(name, { timeout: NO_TIMEOUT }, async (t) => settle(await run(t.signal), t));
    }
    after(() => suite.close(), { timeout: NO_TIMEOUT });
  });
}

/**
 * Maps the report to the test. `t.skip` does not stop the test function, so nothing may follow it:
 * the report makes at most one call.
 */
function settle(report: TestReport, t: TestNotes): void {
  if (report.status === 'skip') t.skip(report.message);
  else if (report.warning !== undefined) t.diagnostic(`warning: ${report.warning}`);
}
