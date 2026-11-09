import { AsyncLocalStorage } from 'node:async_hooks';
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
import { afterAll, describe, expect, test } from 'vitest';

/** The parts of the Vitest test context that the adapter uses. Vitest 4 and 5 have all of them. */
interface TestContext {
  /** Aborts when the test times out, or when Vitest cancels the run. */
  signal: AbortSignal;
  skip(note: string): never;
  annotate(message: string, type: string): Promise<unknown>;
  /**
   * The running test: `expect.soft` records its failures in `result.errors` and sets `result.state`
   * to `fail`, and Vitest lets a test annotate only while the state is `run`.
   */
  task: {
    result?: { state?: string; errors?: unknown[] };
    suite?: { tasks: readonly { name: string; mode: string; type: string }[] };
  };
}

/**
 * A timeout of 0 turns off the Vitest timeout, for a test and for a hook, in Vitest 4 and 5. A case
 * runs up to `trials + errorRetries` trials, and a reporter may upload when it closes, so the
 * default `testTimeout` (5 s) and `hookTimeout` (10 s) would stop a model call or a slow reporter.
 * Bound each trial with `trialTimeoutMs` instead.
 */
const NO_TIMEOUT = 0;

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
 * Options that Vitest 4 and 5 accept. The trial policy owns repeats, so the runner does not
 * retry or repeat. The tests run in order, also with `--sequence.concurrent` or
 * `--sequence.shuffle`: Vitest 5 has no `sequential` option, but `concurrent: false` works in all.
 */
const SUITE_OPTIONS = {
  concurrent: false,
  shuffle: false,
  retry: 0,
  repeats: 0,
  timeout: NO_TIMEOUT,
};

/**
 * Declares a Vitest suite for an eval in the test form: each test that `it` declares is one case,
 * named by the test name, and its body runs as the trials of the case. A last test, `set checks`,
 * follows when the eval has set checks. Call it at the top level of a test file. It calls `declare`
 * once, when it is called, and throws for a wrong option or test, and for an eval with no test.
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
 * Declares a Vitest suite for an eval definition: one test per case, named by the case id, and a
 * last test, `set checks`, when the eval has set checks. Call it at the top level of a test file.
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
  // Each suite gets its own copy: Vitest keeps a reference to the options object.
  describe(suite.name, { ...SUITE_OPTIONS }, () => {
    let selected = false;
    for (const { name, mode, run } of suite.tests) {
      const declareTest = mode === undefined ? test : test[mode];
      // Vitest aborts the signal when it cancels the run: the case then stops its work.
      declareTest(name, async (ctx) => {
        if (!selected) {
          // Vitest resolves `only` and name filters before the first test starts.
          suite.select(
            ctx.task.suite?.tasks
              .filter(
                (task) => task.type === 'test' && (task.mode === 'run' || task.mode === 'only'),
              )
              .map((task) => task.name) ?? [name],
          );
          selected = true;
        }
        const report = await run(ctx.signal, trialHooks(ctx));
        await settle(report, ctx);
      });
    }
    afterAll(() => suite.close(), NO_TIMEOUT);
  });
}

/** Maps the report to the test: the trial counts as an annotation, then the outcome. */
async function settle(report: TestReport, ctx: TestContext): Promise<void> {
  if (report.case !== undefined) await ctx.annotate(report.case.trials, 'trials');
  if (report.status === 'fail' && report.case?.logs?.length)
    await ctx.annotate(report.case.logs.join('\n'), 'logs');
  if (report.status === 'fail') throw report.error;
  // `ctx.skip` throws, so nothing follows it.
  if (report.status === 'skip') return ctx.skip(report.message);
  if (report.warning !== undefined) await ctx.annotate(report.warning, 'warning');
}

/**
 * What the test gives to the trials of its case: after each trial, the runner feature that the trial
 * used and that does not combine with trials, or `undefined`. The case then ends in `error` with the
 * reason of the refusal.
 *
 * - A failure of `expect.soft`, which Vitest records on the test instead of throwing. The soft
 *   failures leave the test: Vitest would fail it for them whatever the verdict, and it refuses an
 *   annotation after that.
 * - An expected number of assertions, which Vitest would count over all the trials. The count is
 *   reset, so that the case reports the reason once.
 * - A snapshot assertion: the counters of the snapshot state of the file changed during the trial.
 *   Each trial asserts on a new output, so a snapshot would hold the output of one trial.
 */
function trialHooks(ctx: TestContext): TrialHooks {
  let snapshots = snapshotCount();
  return {
    withinTrial(matcher, body) {
      return activeMatcher.run(matcher, body);
    },
    afterTrial(): RefusedFeature | undefined {
      const { result } = ctx.task;
      if (result?.errors?.length) {
        result.errors = [];
        result.state = 'run';
        return 'expect.soft';
      }
      const { expectedAssertionsNumber, isExpectingAssertions } = expect.getState();
      if (expectedAssertionsNumber !== null || isExpectingAssertions) {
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
 * state. Each assertion (`toMatchSnapshot`, `toMatchInlineSnapshot`, `toMatchFileSnapshot`, ...)
 * adds one to `added`, `matched`, `unmatched` or `updated`. Vitest keeps each counter as a map
 * whose `valueOf` is its total. 0 when the file has no snapshot state.
 */
function snapshotCount(): number {
  const state: unknown = expect.getState().snapshotState;
  if (typeof state !== 'object' || state === null) return 0;
  const counters = state as Record<string, unknown>;
  return ['added', 'matched', 'unmatched', 'updated'].reduce(
    (sum, key) => sum + (Number(counters[key]) || 0),
    0,
  );
}
