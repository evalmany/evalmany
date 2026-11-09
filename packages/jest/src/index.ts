import { AsyncLocalStorage } from 'node:async_hooks';
import { afterAll, describe, expect, test } from '@jest/globals';
import type { EvalDefinition } from '@trialkit/core';
import {
  createSuite,
  createTestSuite,
  type EvalIt,
  type EvalOptions,
  type MatcherContext,
  type RefusedFeature,
  type Suite,
  type SuiteOptions,
  type TestReport,
  type TrialHooks,
} from '@trialkit/core/adapter';
import { withDefaultReporters } from '@trialkit/core/node';

/**
 * Jest's default `testTimeout` is 5 s, and `0` means that default. A case runs up to
 * `trials + errorRetries` trials, and a reporter may upload when it closes, so the eval's tests
 * and its closing hook use the longest timer that Jest accepts instead. Bound each trial with
 * `trialTimeoutMs`.
 */
const NO_TIMEOUT = 2 ** 31 - 1;

interface MatcherThis {
  isNot?: boolean;
}

interface MatcherResult {
  pass: boolean;
  message(): string;
}

const activeMatcher = new AsyncLocalStorage<MatcherContext>();

/**
 * An opt-in async matcher that records a scorer in the running trial. Register it with
 * `expect.extend(evalMatchers)` in the app's test setup, then await `expect(output).toPass(...)`.
 */
export const evalMatchers = {
  async toPass(
    this: MatcherThis,
    received: unknown,
    scorer: unknown,
    expected?: unknown,
  ): Promise<MatcherResult> {
    const matcher = matcherForTrial();
    if (this.isNot) {
      return matcher.reject(
        'expect(...).not.toPass() does not work in an eval test; toPass records a score that must pass',
      );
    }
    await matcher.score(scorer, received, expected);
    return { pass: true, message: () => 'the scorer passed' };
  },
};

function matcherForTrial(): MatcherContext {
  const matcher = activeMatcher.getStore();
  if (matcher === undefined) {
    throw new TypeError('toPass: call it inside a running trial of describeEval');
  }
  return matcher;
}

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
            // Jest has no public selected-test list. Do not look ahead under a name filter.
            const { testNamePattern } = expect.getState() as { testNamePattern?: unknown };
            const filtered =
              testNamePattern != null ||
              process.argv.some(
                (arg) => arg.startsWith('-t') || arg.startsWith('--testNamePattern'),
              );
            suite.select(filtered ? [name] : suite.tests.map((entry) => entry.name));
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

/**
 * What the test gives to the trials of its case: after each trial, the runner feature that the trial
 * used and that does not combine with trials, or `undefined`. The case then ends in `error` with the
 * reason of the refusal.
 *
 * - An expected number of assertions, which Jest would count over all the trials of the test. The
 *   count is reset, so that the case reports the reason once.
 * - A snapshot assertion: the counters of the snapshot state of the file changed during the trial.
 *   Each trial asserts on a new output, so a snapshot would hold the output of one trial.
 */
function trialHooks(): TrialHooks {
  let snapshots = snapshotCount();
  return {
    withinTrial(matcher, body) {
      return activeMatcher.run(matcher, body);
    },
    afterTrial(): RefusedFeature | undefined {
      const { expectedAssertionsNumber, isExpectingAssertions } = expect.getState();
      if (expectedAssertionsNumber != null || isExpectingAssertions) {
        expect.setState({ expectedAssertionsNumber: null, isExpectingAssertions: false });
        return 'expect.assertions';
      }
      const count = snapshotCount();
      if (count === snapshots) return undefined;
      snapshots = count;
      return 'snapshot';
    },
  };
}

/**
 * How many snapshot assertions the test file made so far: the sum of the counters of its snapshot
 * state. Each assertion (`toMatchSnapshot`, `toMatchInlineSnapshot`, ...) adds one to `added`,
 * `matched`, `unmatched` or `updated`. 0 when the file has no snapshot state.
 */
function snapshotCount(): number {
  // jest-snapshot adds `snapshotState` to the state of `expect`; the types of `expect` lack it.
  const matcherState: object = expect.getState();
  const state = 'snapshotState' in matcherState ? matcherState.snapshotState : undefined;
  if (typeof state !== 'object' || state === null) return 0;
  const counters = state as Record<string, unknown>;
  return ['added', 'matched', 'unmatched', 'updated'].reduce(
    (sum, key) => sum + (Number(counters[key]) || 0),
    0,
  );
}

function say(level: 'info' | 'warn', testName: string, text: string): void {
  // biome-ignore lint/suspicious/noConsole: the console is the only place for a note on a passing Jest test
  console[level](`${testName}: ${text}`);
}
