// The part of a runner adapter that does not depend on the runner. `@trialkit/vitest`,
// `@trialkit/jest` and `@trialkit/node-test` use it, and so can an adapter for another runner. It
// uses only ECMAScript and web APIs, so it runs in every runtime. The package exports this file as
// `@trialkit/core/adapter`.
import { canonicalCases } from './hash.js';
import { caseReport, checksReport, problems, type TestReport } from './report.js';
import { type Run, type StartRunOptions, startRun } from './run.js';
import type { EvalDefinition } from './types.js';
import { requireText, validate } from './validate.js';

/**
 * The options of `evalSuite` in every runner adapter: the options of `startRun` except `signal`,
 * and `name`. The cases of a suite run one after another, so there is no `concurrency`. An adapter
 * passes the abort signal of the test, when the runner has one, to its case.
 */
export interface SuiteOptions extends Omit<StartRunOptions, 'signal'> {
  /**
   * The suite name. Default: the eval name. Set it when one file runs the same eval several times,
   * for example once per model, so each suite has its own name in the test output.
   */
  name?: string;
}

export type { TestReport };

/** One test of a suite: a case, or the set checks. */
export interface SuiteTest {
  /** The case id, or `set checks`. */
  readonly name: string;
  /**
   * Runs the test and returns what the runner does with it. The promise rejects when the test
   * fails: with an `Error` for a case that failed or a set check that failed, and with
   * `infrastructureError` for a case that ended in `error`. Let it reject, so the runner fails the
   * test. `signal` is the abort signal of the runner's test, when it has one: it stops this case
   * only. A test runs once. A second call, for example when the runner retries the test, gets the
   * first result.
   */
  run(signal?: AbortSignal): Promise<TestReport>;
}

/** The tests of one eval, for a runner. `createSuite` makes it. */
export interface Suite {
  /** The suite name: the `name` option, or else the eval name. */
  readonly name: string;
  /** One test for each case, in dataset order, and `set checks` after them when the eval has checks. */
  readonly tests: readonly SuiteTest[];
  /**
   * Ends the run and closes the reporters. Call it once, from a hook that runs after the tests and
   * has no timeout: a reporter may upload when it closes. It rejects, so that the runner fails the
   * suite, when a reporter threw, when the run stopped early (`summary.stoppedBy`), or when cases
   * ran but none ran to a verdict, for example when every case skipped. A skipped test does not
   * fail, so without this such a run would pass. It does nothing when no test ran, or when
   * `startRun` threw: the tests reported that error.
   */
  close(): Promise<void>;
}

const CHECKS_TEST = 'set checks';

/**
 * Prepares the tests of an eval for a runner: validates, starts the run when the first test runs,
 * and tells what each test does. The runner adapter declares one test for each of `tests`, and a
 * hook that calls `close()` after them.
 *
 * It throws when you call it, so that a wrong definition or option fails the test file at once,
 * with one error, not every test with the same error. It checks what `startRun` checks, and its
 * errors have the same messages: the name of the suite (the `name` option, or else the name of the
 * eval), the definition, the dataset (it needs a case, and a runner uses each case id as the name of
 * a test, so the ids must be non-empty and unique), the JSON values of the dataset, and the options.
 * It also throws when the eval has set checks and a case has the id `set checks`, the name of the
 * last test.
 */
export function createSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: SuiteOptions = {},
): Suite {
  const { name: suiteName, ...runOptions } = options;
  if (suiteName !== undefined) requireText('name', suiteName);
  const { datasetId } = validate(definition, runOptions);
  canonicalCases(definition.dataset);
  const name = suiteName ?? definition.name;
  const { cases } = definition.dataset;
  if (definition.checks?.length && cases.some((evalCase) => evalCase.id === CHECKS_TEST)) {
    throw new TypeError(
      `dataset "${datasetId}" has a case with id "${CHECKS_TEST}", the name of the test for the set checks; rename the case`,
    );
  }

  // The first test that runs starts the run. Thus a name filter that drops every test starts no
  // run, and no reporter writes a file.
  let run: Promise<Run<I, E>> | undefined;
  const started = (): Promise<Run<I, E>> => {
    run ??= startRun(definition, runOptions);
    return run;
  };
  // The run ends with the `set checks` test, so every case must run before it.
  let checksStarted = false;

  const tests: SuiteTest[] = cases.map((evalCase) => ({
    name: evalCase.id,
    run: once(async (signal) => {
      const current = await started();
      if (checksStarted) throw new Error(outOfOrder(name, evalCase.id));
      return caseReport(await current.runCase(evalCase, signal && { signal }));
    }),
  }));
  if (definition.checks?.length) {
    tests.push({
      name: CHECKS_TEST,
      run: once(async () => {
        checksStarted = true;
        return checksReport((await (await started()).finish()).checks);
      }),
    });
  }

  return {
    name,
    tests,
    async close() {
      // When the run did not start, the tests reported the error.
      const current = await run?.catch(() => undefined);
      const lines = current === undefined ? [] : problems(await current.finish());
      if (lines.length > 0) throw new Error(lines.join('\n'));
    },
  };
}

/** Runs `fn` on the first call. A later call, for example the retry of a test, gets that result. */
function once(fn: SuiteTest['run']): SuiteTest['run'] {
  let result: Promise<TestReport> | undefined;
  return (signal) => {
    result ??= fn(signal);
    return result;
  };
}

/** Random or changed order can run `set checks`, which ends the run, before a case. */
function outOfOrder(suite: string, caseId: string): string {
  return `${suite} > ${caseId} ran after "${CHECKS_TEST}", which ends the run. The tests of an eval must run in order: do not randomize or reorder them.`;
}
