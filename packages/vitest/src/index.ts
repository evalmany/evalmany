import {
  type CasePredicate,
  type CaseResult,
  type CheckResult,
  type EvalDefinition,
  infrastructureError,
  type Reporter,
  type Run,
  startRun,
  type TrialResult,
} from '@trialkit/core';
import { afterAll, describe, test } from 'vitest';

export interface EvalSuiteOptions {
  reporters?: readonly Reporter[];
  /** Aborts a trial that takes longer; the trial ends in `error`. Use it to limit model calls. */
  trialTimeoutMs?: number;
  /** Free-form labels for the run, for example the git commit or the environment. */
  labels?: Record<string, string>;
  /** The outcome of a set check when some of its cases did not run, for example with `-t`. Default: `skip`. */
  partialChecks?: 'skip' | 'fail';
  /** Cases that do not match get the outcome `skip`. */
  filter?: CasePredicate;
  /** `fail` (default): an `error` case fails its test with an infrastructure error; `skip`: it skips with the reason. */
  errorOutcome?: 'fail' | 'skip';
  /**
   * Vitest timeout for each test of the eval, ms. Default: no timeout. A case runs up to
   * `attempts + errorRetries` trials, so Vitest's default `testTimeout` (5 s) would stop model
   * calls. Limit each trial with `trialTimeoutMs` instead.
   */
  testTimeoutMs?: number;
}

/** The parts of the Vitest test context that the adapter uses. Vitest 4 and 5 have both. */
interface TestContext {
  skip(note: string): never;
  annotate(message: string, type: string): Promise<unknown>;
}

const CHECK_MARK: Record<CheckResult['outcome'], string> = {
  pass: '✓',
  fail: '✗',
  error: '!',
  skip: '-',
};

/**
 * Declares a Vitest suite for the eval: one test per case, named by the case id, and a last test,
 * `set checks`, when the eval has set checks. Call it at the top level of a test file.
 */
export function evalSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: EvalSuiteOptions = {},
): void {
  const { errorOutcome = 'fail', testTimeoutMs, ...runOptions } = options;
  let run: Promise<Run<I, E>> | undefined;
  // The first test that runs starts the run. Thus a name filter (-t) works, and an invalid
  // definition fails the tests.
  const started = (): Promise<Run<I, E>> => {
    run ??= startRun(definition, runOptions);
    return run;
  };

  describe(definition.name, suiteOptions(testTimeoutMs), () => {
    for (const evalCase of definition.dataset.cases) {
      test(evalCase.id, async (ctx) => {
        const result = await (await started()).runCase(evalCase);
        await reportCase(result, ctx, errorOutcome);
      });
    }
    if (definition.checks?.length) {
      test('set checks', async (ctx) => {
        const { checks } = await (await started()).finish();
        reportChecks(checks, ctx);
      });
    }
    // Closes the reporters. A reporter error (for example, a results file that was not written)
    // fails this hook, and thus the suite. The outcomes of the tests do not change.
    afterAll(async () => {
      // When the run did not start, the tests reported the error.
      const current = await run?.catch(() => undefined);
      const errors = (await current?.finish())?.reporterErrors ?? [];
      if (errors.length > 0) {
        const lines = errors.map(({ name, message }) => `reporter error: ${name}: ${message}`);
        throw new Error(lines.join('\n'));
      }
    });
  });
}

/**
 * Options that Vitest 4 and 5 both accept. The trial policy owns repeats, so the runner does not
 * retry or repeat. The tests run in order, also with `--sequence.concurrent` or
 * `--sequence.shuffle`: Vitest 5 has no `sequential` option, but `concurrent: false` works in both.
 * A timeout of 0 turns off the Vitest timeout in both.
 */
function suiteOptions(testTimeoutMs: number | undefined) {
  return { concurrent: false, shuffle: false, retry: 0, repeats: 0, timeout: testTimeoutMs ?? 0 };
}

async function reportCase(
  result: CaseResult,
  ctx: TestContext,
  errorOutcome: 'fail' | 'skip',
): Promise<void> {
  const reason = result.reason ?? result.outcome;
  switch (result.outcome) {
    case 'pass':
      return;
    case 'xpass':
      await ctx.annotate(reason, 'warning');
      return;
    case 'fail':
      throw new Error(failureMessage(reason, result.trials));
    case 'error':
      if (errorOutcome === 'fail') throw infrastructureError(reason);
      return ctx.skip(`error: ${reason}`);
    case 'xfail':
      return ctx.skip(`xfail: ${reason}`);
    case 'skip':
      return ctx.skip(reason);
  }
}

/** The case reason, then the failing scores and the error of each trial, one per line. */
function failureMessage(reason: string, trials: readonly TrialResult[]): string {
  const lines = trials.flatMap(({ attempt, scores, error }) => [
    ...scores
      .filter((score) => !score.pass)
      .map((score) => `trial ${attempt}: ${score.name}: ${score.reason ?? `value ${score.value}`}`),
    ...(error ? [`trial ${attempt}: ${error.name}: ${error.message}`] : []),
  ]);
  return [reason, ...lines.map((line) => `  ${line}`)].join('\n');
}

/** Fails when a check failed or errored; skips when every check skipped (some cases did not run). */
function reportChecks(checks: readonly CheckResult[], ctx: TestContext): void {
  const lines = checks.map(
    ({ name, outcome, reason }) =>
      `${CHECK_MARK[outcome]} ${name}: ${outcome}${reason ? ` — ${reason}` : ''}`,
  );
  const failed = checks.filter(({ outcome }) => outcome === 'fail' || outcome === 'error');
  if (failed.length > 0) {
    throw new Error(
      [`${failed.length} of ${checks.length} set checks failed`, ...lines].join('\n'),
    );
  }
  if (checks.every(({ outcome }) => outcome === 'skip')) ctx.skip(lines.join('; '));
}
