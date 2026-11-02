// The part of `createSuite` and `createTestSuite` that does not depend on the form of the eval: the
// tests, the one run of each test, the order of the cases and the set checks, and close().
import { checksReport, problems, type TestReport } from './report.js';
import type { Run, StartRunOptions } from './run.js';
import type { EvalCase } from './types.js';

/**
 * The options of `evalSuite` in every runner adapter: the options of `startRun` except `signal`,
 * and `name`. The cases of a suite run one after another, so there is no `concurrency`. An adapter
 * passes the abort signal of the test, when the runner has one, to its case. The adapters of
 * Vitest, Jest and node:test give a suite with no `reporters` one `jsonlFile` that writes to
 * `eval-results/` (`withDefaultReporters` in `@trialkit/core/node`).
 */
export interface SuiteOptions extends Omit<StartRunOptions, 'signal'> {
  /**
   * The suite name. Default: the eval name. Set it when one file runs the same eval several times,
   * for example once per model, so each suite has its own name in the test output.
   */
  name?: string;
}

/** The name of the last test of a suite whose eval has set checks. */
export const CHECKS_TEST = 'set checks';

/** A runner feature that does not combine with trials (design section 10). */
export type RefusedFeature = 'expect.soft' | 'expect.assertions' | 'snapshot';

/**
 * What the runner's test gives to the trials of a test-form case. The adapter knows its runner, so
 * it can tell when a trial used a runner feature that does not combine with trials.
 */
export interface TrialHooks {
  /**
   * Called after each trial of a test-form case, when the body ended. Returns the feature that the
   * trial used, or `undefined`. The case then ends in `error`, with a message that says why.
   */
  afterTrial?(): RefusedFeature | undefined;
}

/** One test of a suite: a case, or the set checks. */
export interface SuiteTest {
  /** The case id, or `set checks`. */
  readonly name: string;
  /**
   * `only` or `skip` for a case of the test form that `it.only` or `it.skip` declared: the adapter
   * declares the test with the `only` or the `skip` of its runner. Absent for the other tests.
   */
  readonly mode?: 'only' | 'skip';
  /**
   * Runs the test and returns what the runner does with it (`TestReport`). `signal` is the abort
   * signal of the runner's test, when it has one: it stops this case only. `hooks` let the adapter
   * check each trial of a test-form case. A test runs once. A second call, for example when the
   * runner retries the test, gets the first result. The promise rejects when the test cannot run:
   * the run did not start, the case ran after `set checks`, or `filter` threw.
   */
  run(signal?: AbortSignal, hooks?: TrialHooks): Promise<TestReport>;
}

/** The tests of one eval, for a runner. `createSuite` and `createTestSuite` make it. */
export interface Suite {
  /** The suite name: the `name` option, or else the eval name. */
  readonly name: string;
  /** One test for each case, in order, and `set checks` after them when the eval has checks. */
  readonly tests: readonly SuiteTest[];
  /**
   * Ends the run and closes the reporters. Call it once, from a hook that runs after the tests and
   * has no timeout: a reporter may upload when it closes. It rejects, so that the runner fails the
   * suite, with one line for each problem (`problems`): a reporter threw, the run stopped early
   * (`summary.stoppedBy`), cases ran but none ran to a verdict (for example when every case
   * skipped), a set check is partial because cases skipped while they ran (`ctx.skip`, `filter`),
   * or the run has a `tokenBudget` and its trials reported no token. A skipped test does not fail,
   * so without this such a run would pass. It does nothing when no test ran, or when the run did
   * not start: the tests reported that error.
   */
  close(): Promise<void>;
}

/** What `buildSuite` needs to know about an eval that was validated. */
export interface SuiteParts<I, E> {
  name: string;
  cases: readonly EvalCase<I, E>[];
  modes?: ReadonlyMap<string, 'only' | 'skip'>;
  hasChecks: boolean;
  /** The stack frames of the call that declared the suite, for a failure of the set checks. */
  declared: string;
  /** The `tokenBudget` option of the run, for the line of `close()` about a budget that counted nothing. */
  tokenBudget?: number | undefined;
  /** Starts the run. The first test that runs calls it, once. */
  start(): Promise<Run<I, E>>;
  /** Runs one case in the run and tells what its test does. */
  runCase(
    run: Run<I, E>,
    evalCase: EvalCase<I, E>,
    signal: AbortSignal | undefined,
    hooks: TrialHooks | undefined,
  ): Promise<TestReport>;
}

export function buildSuite<I, E>(parts: SuiteParts<I, E>): Suite {
  const { name } = parts;
  // The first test that runs starts the run. Thus a name filter that drops every test starts no
  // run, and no reporter writes a file.
  let run: Promise<Run<I, E>> | undefined;
  const started = (): Promise<Run<I, E>> => {
    run ??= parts.start();
    return run;
  };
  // The run ends with the `set checks` test, so every case must run before it.
  let checksStarted = false;

  const tests: SuiteTest[] = parts.cases.map((evalCase) => {
    const mode = parts.modes?.get(evalCase.id);
    return {
      name: evalCase.id,
      ...(mode !== undefined && { mode }),
      run: once(async (signal, hooks) => {
        const current = await started();
        if (checksStarted) throw new Error(outOfOrder(name, evalCase.id));
        return parts.runCase(current, evalCase, signal, hooks);
      }),
    };
  });
  if (parts.hasChecks) {
    tests.push({
      name: CHECKS_TEST,
      run: once(async () => {
        checksStarted = true;
        return checksReport((await (await started()).finish()).checks, parts.declared);
      }),
    });
  }

  return {
    name,
    tests,
    async close() {
      // When the run did not start, the tests reported the error.
      const current = await run?.catch(() => undefined);
      const lines =
        current === undefined
          ? []
          : problems(await current.finish(), {
              cases: parts.cases,
              tokenBudget: parts.tokenBudget,
            });
      if (lines.length > 0) throw new Error(lines.join('\n'));
    },
  };
}

/** Runs `fn` on the first call. A later call, for example the retry of a test, gets that result. */
function once(fn: SuiteTest['run']): SuiteTest['run'] {
  let result: Promise<TestReport> | undefined;
  return (signal, hooks) => {
    result ??= fn(signal, hooks);
    return result;
  };
}

/** Random or changed order can run `set checks`, which ends the run, before a case. */
function outOfOrder(suite: string, caseId: string): string {
  return `${suite} > ${caseId} ran after "${CHECKS_TEST}", which ends the run. The tests of an eval must run in order: do not randomize or reorder them.`;
}
