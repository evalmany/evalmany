import { after, describe, type TestContext, test } from 'node:test';
import type { EvalDefinition } from '@trialkit/core';
import {
  createSuite,
  createTestSuite,
  type EvalIt,
  type EvalOptions,
  type Suite,
  type SuiteOptions,
  type TestReport,
} from '@trialkit/core/adapter';
import { withDefaultReporters } from '@trialkit/core/node';

export type { EvalIt, EvalOptions, EvalTestContext, SuiteOptions } from '@trialkit/core/adapter';

/** The parts of the node:test context that the adapter uses. */
type TestNotes = Pick<TestContext, 'skip' | 'diagnostic'>;

/**
 * node:test has no default timeout, but `--test-timeout` sets one for every test and hook that
 * does not set its own. A case runs up to `trials + errorRetries` trials, and a reporter may
 * upload when it closes, so the eval's tests and its closing hook turn that timeout off: the
 * longest timer that node:test accepts. Bound each trial with `trialTimeoutMs` instead.
 */
const NO_TIMEOUT = 2 ** 31 - 1;

/**
 * Declares a node:test suite for an eval in the test form: each test that `it` declares is one
 * case, named by the test name, and its body runs as the trials of the case. A last test, `set
 * checks`, follows when the eval has set checks. Call it at the top level of a test file. It calls
 * `declare` once, when it is called, and throws for a wrong option or test, and for an eval with
 * no test. The tests run in order: `set checks` ends the run, so do not randomize the order.
 * With no `reporters` option, the suite writes each run to `eval-results/` as JSON Lines
 * (`withDefaultReporters`); `reporters: []` records nothing.
 */
export function describeEval<I, O>(
  name: string,
  options: EvalOptions<I, O>,
  declare: (it: EvalIt<I, O>) => void,
): void {
  declareSuite(createTestSuite(name, withDefaultReporters(options), declare, describeEval));
}

/**
 * Declares a node:test suite for an eval definition: one test per case, named by the case id, and
 * a last test, `set checks`, when the eval has set checks. Call it at the top level of a test file.
 * The tests run in order: `set checks` ends the run, so do not randomize the order.
 * With no `reporters` option, the suite writes each run to `eval-results/` as JSON Lines
 * (`withDefaultReporters`); `reporters: []` records nothing.
 */
export function evalSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: SuiteOptions = {},
): void {
  declareSuite(createSuite(definition, withDefaultReporters(options), evalSuite));
}

function declareSuite(suite: Suite): void {
  // `concurrency: false` keeps the tests in order, also inside a suite that sets `concurrency`.
  describe(suite.name, { concurrency: false }, () => {
    let selected = false;
    for (const { name, mode, run } of suite.tests) {
      const options = { timeout: NO_TIMEOUT, ...(mode !== undefined && { [mode]: true }) };
      // node:test aborts the signal when it cancels the test: the case then stops its work.
      test(name, options, async (t) => {
        if (!selected) {
          // node:test has no public selected-test list. A CLI name filter disables look-ahead.
          const nameFilter = (arg: string) =>
            arg.startsWith('--test-name-pattern') || arg.startsWith('--test-skip-pattern');
          const filtered = process.execArgv.some(nameFilter);
          suite.select(filtered ? [name] : suite.tests.map((entry) => entry.name));
          selected = true;
        }
        settle(await run(t.signal), t);
      });
    }
    after(() => suite.close(), { timeout: NO_TIMEOUT });
  });
}

/**
 * Maps the report to the test: the trial counts as a diagnostic, then the outcome. `t.skip` does
 * not stop the test function, so nothing may follow it: the report makes at most one more call.
 */
function settle(report: TestReport, t: TestNotes): void {
  if (report.case !== undefined) t.diagnostic(report.case.trials);
  if (report.status === 'fail' && report.case?.logs?.length)
    t.diagnostic(`logs:\n${report.case.logs.join('\n')}`);
  if (report.status === 'fail') throw report.error;
  if (report.status === 'skip') t.skip(report.message);
  else if (report.warning !== undefined) t.diagnostic(`warning: ${report.warning}`);
}
