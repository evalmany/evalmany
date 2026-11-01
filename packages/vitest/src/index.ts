import type { EvalDefinition } from '@trialkit/core';
import { createSuite, type SuiteOptions, type TestReport } from '@trialkit/core/adapter';
import { afterAll, describe, test } from 'vitest';

/** The parts of the Vitest test context that the adapter uses. Vitest 4 and 5 have all of them. */
interface TestContext {
  /** Aborts when the test times out, or when Vitest cancels the run. */
  signal: AbortSignal;
  skip(note: string): never;
  annotate(message: string, type: string): Promise<unknown>;
}

/**
 * A timeout of 0 turns off the Vitest timeout, for a test and for a hook, in Vitest 4 and 5. A case
 * runs up to `attempts + errorRetries` trials, and a reporter may upload when it closes, so the
 * default `testTimeout` (5 s) and `hookTimeout` (10 s) would stop a model call or a slow reporter.
 * Bound each trial with `trialTimeoutMs` instead.
 */
const NO_TIMEOUT = 0;

/**
 * Options that Vitest 4 and 5 both accept. The trial policy owns repeats, so the runner does not
 * retry or repeat. The tests run in order, also with `--sequence.concurrent` or
 * `--sequence.shuffle`: Vitest 5 has no `sequential` option, but `concurrent: false` works in both.
 */
const SUITE_OPTIONS = {
  concurrent: false,
  shuffle: false,
  retry: 0,
  repeats: 0,
  timeout: NO_TIMEOUT,
};

/**
 * Declares a Vitest suite for the eval: one test per case, named by the case id, and a last test,
 * `set checks`, when the eval has set checks. Call it at the top level of a test file.
 */
export function evalSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options?: SuiteOptions,
): void {
  const suite = createSuite(definition, options);
  // Each suite gets its own copy: Vitest keeps a reference to the options object.
  describe(suite.name, { ...SUITE_OPTIONS }, () => {
    for (const { name, run } of suite.tests) {
      // Vitest aborts the signal when it cancels the run: the case then stops its work.
      test(name, async (ctx) => settle(await run(ctx.signal), ctx));
    }
    afterAll(() => suite.close(), NO_TIMEOUT);
  });
}

/** Maps the report to the test. `ctx.skip` throws, so nothing follows it. */
async function settle(report: TestReport, ctx: TestContext): Promise<void> {
  if (report.status === 'skip') return ctx.skip(report.message);
  if (report.warning !== undefined) await ctx.annotate(report.warning, 'warning');
}
