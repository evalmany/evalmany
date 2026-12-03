import { after, describe, type TestContext, test } from 'node:test';
import type { EvalDefinition, TrialPolicy } from '@trialkit/core';
import {
  bindSuiteDefaults,
  createSuite,
  createSuiteScopes,
  createTestSuite,
  type EvalIt,
  type EvalOptions,
  type Suite,
  type SuiteOptions,
  type SuiteTest,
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

const scopeForFile = createSuiteScopes();

/** Declares a node:test suite from test bodies; `declare` runs immediately. */
export function describeEval<I, O>(
  name: string,
  options: EvalOptions<I, O>,
  declare: (it: EvalIt<I, O>) => void,
): void {
  declareSuite(createTestSuite(name, withDefaultReporters(options), declare, describeEval));
}

/** Declares a node:test suite from an eval definition. */
export function evalSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: SuiteOptions = {},
): void {
  declareSuite(createSuite(definition, withDefaultReporters(options), evalSuite));
}

/** Binds shared trial-policy defaults to this pair of suite declaration functions. */
export function withDefaults(defaults: TrialPolicy): {
  describeEval: typeof describeEval;
  evalSuite: typeof evalSuite;
} {
  return bindSuiteDefaults(defaults, declareSuite, withDefaultReporters);
}

function declareSuite(suite: Suite): void {
  let declarationFailure: { error: unknown } | undefined;
  // `concurrency: false` keeps the tests in order, also inside a suite that sets `concurrency`.
  describe(suite.name, { concurrency: false }, ({ filePath }) => {
    let tests: readonly SuiteTest[];
    try {
      tests = suite.testsFor(scopeForFile(filePath));
    } catch (error) {
      declarationFailure = { error };
      return;
    }
    let selected = false;
    for (const { name, mode, run } of tests) {
      const options = { timeout: NO_TIMEOUT, ...(mode !== undefined && { [mode]: true }) };
      // node:test aborts the signal when it cancels the test: the case then stops its work.
      test(name, options, async (t) => {
        if (!selected) {
          // node:test has no public selected-test list. A CLI name filter disables look-ahead.
          const nameFilter = (arg: string) =>
            arg.startsWith('--test-name-pattern') || arg.startsWith('--test-skip-pattern');
          const filtered = process.execArgv.some(nameFilter);
          suite.select(filtered ? [name] : tests.map((entry) => entry.name));
          selected = true;
        }
        settle(await run(t.signal), t);
      });
    }
    after(() => suite.close(), { timeout: NO_TIMEOUT });
  });
  // Node calls the builder synchronously but catches its throws as suite failures. Throw from
  // the declaration itself so a child-test filter cannot turn the file into a pass.
  if (declarationFailure !== undefined) throw declarationFailure.error;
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
