import { afterAll, describe, test } from '@jest/globals';
import type { EvalDefinition } from '@trialkit/core';
import { createSuite, type SuiteOptions, type TestReport } from '@trialkit/core/adapter';

/**
 * Jest's default `testTimeout` is 5 s, and `0` means that default. A case runs up to
 * `attempts + errorRetries` trials, and a reporter may upload when it closes, so the eval's tests
 * and its closing hook use the longest timer that Jest accepts instead. Bound each trial with
 * `trialTimeoutMs`.
 */
const NO_TIMEOUT = 2 ** 31 - 1;

/**
 * Declares a Jest suite for the eval: one test per case, named by the case id, and a last test,
 * `set checks`, when the eval has set checks. Call it at the top level of a test file. The tests
 * run in order: `set checks` ends the run, so do not randomize the order.
 */
export function evalSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options?: SuiteOptions,
): void {
  const suite = createSuite(definition, options);
  describe(suite.name, () => {
    for (const { name, run } of suite.tests) {
      // A Jest test has no abort signal, so the case runs without one.
      test(name, async () => settle(await run(), `${suite.name} > ${name}`), NO_TIMEOUT);
    }
    afterAll(() => suite.close(), NO_TIMEOUT);
  });
}

/**
 * Maps the report to the test. Jest cannot skip a test that is running, and a test has no
 * annotations. A test that would skip (`skip`, `xfail`, all set checks skipped) therefore passes,
 * and one line on the console says what happened. Jest shows the line with the test file.
 */
function settle(report: TestReport, testName: string): void {
  if (report.status === 'skip') say('info', testName, `skipped (${report.message})`);
  else if (report.warning !== undefined) say('warn', testName, report.warning);
}

function say(level: 'info' | 'warn', testName: string, text: string): void {
  // biome-ignore lint/suspicious/noConsole: the console is the only place for a note on a passing Jest test
  console[level](`${testName}: ${text}`);
}
