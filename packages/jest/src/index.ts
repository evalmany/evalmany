import { afterAll, describe, expect, test } from '@jest/globals';
import type { EvalDefinition } from '@trialkit/core';
import {
  createSuite,
  createTestSuite,
  createTrialHooks,
  type EvalIt,
  type EvalOptions,
  type Suite,
  type SuiteOptions,
  type TestReport,
  type TrialHooks,
} from '@trialkit/core/adapter';
import { createEvalMatchers, withDefaultReporters } from '@trialkit/core/node';

export type { EvalIt, EvalOptions, EvalTestContext, SuiteOptions } from '@trialkit/core/adapter';

/**
 * Jest's default `testTimeout` is 5 s, and `0` means that default. A case runs up to
 * `trials + errorRetries` trials, and a reporter may upload when it closes, so the eval's tests
 * and its closing hook use the longest timer that Jest accepts instead. Bound each trial with
 * `trialTimeoutMs`.
 */
const NO_TIMEOUT = 2 ** 31 - 1;

const { evalMatchers: sharedMatchers, withinTrial } = createEvalMatchers();

/**
 * An opt-in async matcher that records a scorer in the running trial. Register it with
 * `expect.extend(evalMatchers)` in the app's test setup, then await `expect(output).toPass(...)`.
 */
export const evalMatchers = sharedMatchers;

/**
 * Declares a Jest suite for an eval in the test form: each test that `it` declares is one case,
 * named by the test name, and its body runs as the trials of the case. A last test, `set checks`,
 * follows when the eval has set checks. Call it at the top level of a test file. It calls `declare`
 * once, when it is called, and throws for a wrong option or test, and for an eval with no test. The
 * tests run in order: `set checks` ends the run, so do not randomize the order.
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
 * Declares a Jest suite for an eval definition: one test per case, named by the case id, and a last
 * test, `set checks`, when the eval has set checks. Call it at the top level of a test file. The
 * tests run in order: `set checks` ends the run, so do not randomize the order.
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
  describe(suite.name, () => {
    let selected = false;
    for (const { name, mode, run } of suite.tests) {
      const declareTest = mode === undefined ? test : test[mode];
      const testName = `${suite.name} > ${name}`;
      // A Jest test has no abort signal, so the case runs without one.
      declareTest(
        name,
        async () => {
          if (!selected) {
            // Jest's circus state carries CLI and config patterns in both the main process and
            // workers. When that state is unavailable, do not risk starting excluded cases.
            suite.select(jestSelectionActive() ? [name] : suite.tests.map((entry) => entry.name));
            selected = true;
          }
          settle(await run(undefined, trialHooks()), testName);
        },
        NO_TIMEOUT,
      );
    }
    afterAll(() => suite.close(), NO_TIMEOUT);
  });
}

/** Jest's circus state has a local symbol, not a Symbol.for key or an expect state field. */
function jestSelectionActive(): boolean {
  const symbol = Object.getOwnPropertySymbols(globalThis).find(
    (entry) => entry.description === 'JEST_STATE_SYMBOL',
  );
  const state: unknown = symbol === undefined ? undefined : Reflect.get(globalThis, symbol);
  if (typeof state !== 'object' || state === null) return true;
  const { testNamePattern, hasFocusedTests } = state as Record<string, unknown>;
  return testNamePattern !== null || hasFocusedTests !== false;
}

/**
 * The reports whose lines are on the console. Jest runs the function of a test again when it
 * retries the test (`jest.retryTimes`), and `run` gives the same report each time: the test throws
 * again, and its lines are not said twice.
 */
const said = new WeakSet<TestReport>();

/**
 * Maps the report to the test. Jest has no annotations, and it cannot skip a test that is running.
 * The trial counts are one line on the console, `<test>: <outcome>, <counts>`. A test that would
 * skip (`skip`, `xfail`, all set checks skipped) passes, and one more line says what happened. Jest
 * shows the lines with the test file.
 */
function settle(report: TestReport, testName: string): void {
  const first = !said.has(report);
  said.add(report);
  if (first && report.case !== undefined) {
    say('info', testName, `${report.case.outcome}, ${report.case.trials}`);
  }
  if (first && report.status === 'fail' && report.case?.logs?.length)
    say('info', testName, `logs:\n${report.case.logs.join('\n')}`);
  if (report.status === 'fail') throw report.error;
  if (!first) return;
  if (report.status === 'skip') say('info', testName, `skipped (${report.message})`);
  else if (report.warning !== undefined) say('warn', testName, report.warning);
}

/** What the runner gives the trials of one test-form case. */
function trialHooks(): TrialHooks {
  return createTrialHooks({
    getState: () => expect.getState(),
    resetAssertions: () =>
      expect.setState({ expectedAssertionsNumber: null, isExpectingAssertions: false }),
    withinTrial,
  });
}

function say(level: 'info' | 'warn', testName: string, text: string): void {
  // biome-ignore lint/suspicious/noConsole: the console is the only place for a note on a passing Jest test
  console[level](`${testName}: ${text}`);
}
