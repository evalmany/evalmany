// The part of a runner adapter that does not depend on the runner. `@trialkit/vitest`,
// `@trialkit/jest` and `@trialkit/node-test` use it, and so can an adapter for another runner. It
// uses only ECMAScript and web APIs, so it runs in every runtime. The package exports this file as
// `@trialkit/core/adapter`.
import { infrastructureError } from './errors.js';
import { type Run, requireText, type StartRunOptions, startRun, validateOptions } from './run.js';
import type { CaseResult, CheckResult, EvalDefinition, RunResult, TrialResult } from './types.js';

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

/**
 * What the runner does with a test that did not fail. `pass`: the test passes, and the `warning`, if
 * there is one, is a note for the person who reads the result. `skip`: the test skips, with
 * `message` as the note. A runner that cannot skip a test that is running passes it and shows the
 * note instead.
 */
export type TestReport = { status: 'pass'; warning?: string } | { status: 'skip'; message: string };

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
   * suite, when a reporter threw, or when the run stopped early (`summary.stoppedBy`): the cases
   * that did not run are skipped, and no skipped test fails. It does nothing when no test ran, or
   * when `startRun` threw: the tests reported that error.
   */
  close(): Promise<void>;
}

const CHECKS_TEST = 'set checks';

const CHECK_MARK: Record<CheckResult['outcome'], string> = {
  pass: '✓',
  fail: '✗',
  error: '!',
  skip: '-',
};

/**
 * Prepares the tests of an eval for a runner: validates, starts the run when the first test runs,
 * and tells what each test does. The runner adapter declares one test for each of `tests`, and a
 * hook that calls `close()` after them.
 *
 * It throws when you call it, so that a wrong option fails the test file at once, not the first
 * test: for a suite name that is not a non-empty string (the `name` option, or else the name of the
 * eval), for an option of `startRun` that is out of range, and for a dataset with no case. A suite
 * with no case has no test that could report the problem. It does not check the rest of the
 * definition: `startRun` does that when the first test runs, and the tests fail with its error.
 */
export function createSuite<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  options: SuiteOptions = {},
): Suite {
  const { name = definition.name, ...runOptions } = options;
  requireText('name', name);
  validateOptions(runOptions);
  const { id, cases } = definition.dataset;
  if (cases.length === 0) throw new TypeError(`dataset "${id}" has no cases`);
  checkTestNames(id, cases, Boolean(definition.checks?.length));

  // The first test that runs starts the run. Thus a name filter works, and an invalid definition
  // fails the tests that run.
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

/** What fails the suite after the tests: an error that a reporter threw, and a run that stopped early. */
function problems({ reporterErrors, summary }: RunResult): string[] {
  const lines = reporterErrors.map(({ name, message }) => `reporter error: ${name}: ${message}`);
  if (summary.stoppedBy !== undefined) {
    lines.push(`run stopped early by ${summary.stoppedBy}: not every case ran to a verdict`);
  }
  return lines;
}

/** Random order can run `set checks`, which ends the run, before a case. */
function outOfOrder(suite: string, caseId: string): string {
  return `${suite} > ${caseId} ran after "${CHECKS_TEST}", which ends the run. The tests of an eval must run in order: do not randomize them.`;
}

/** Test names are case ids: runners rename or merge duplicates, so ids must be unique and non-empty. */
function checkTestNames(
  datasetId: string,
  cases: readonly { id: unknown }[],
  hasChecks: boolean,
): void {
  const seen = new Set<unknown>();
  for (const { id } of cases) {
    requireText('case id', id);
    if (seen.has(id)) throw new TypeError(`dataset "${datasetId}" has two cases with id "${id}"`);
    if (hasChecks && id === CHECKS_TEST) {
      throw new TypeError(
        `dataset "${datasetId}": a case id cannot be "${CHECKS_TEST}" when the eval has set checks`,
      );
    }
    seen.add(id);
  }
}

/**
 * What the test of a case does with its result. A case that failed or ended in `error` makes the
 * test throw: `error` always fails the test, so an infrastructure problem never looks like a pass
 * or a skip.
 */
function caseReport(result: CaseResult): TestReport {
  const reason = result.reason ?? result.outcome;
  switch (result.outcome) {
    case 'pass':
      return { status: 'pass' };
    case 'xpass':
      return { status: 'pass', warning: reason };
    case 'fail':
      throw new Error(failedCaseMessage(reason, result.trials));
    case 'error':
      throw infrastructureError(erroredCaseMessage(reason, result.trials));
    case 'xfail':
      return { status: 'skip', message: `xfail: ${reason}` };
    case 'skip':
      return { status: 'skip', message: reason };
  }
}

/**
 * What the test of the set checks does with their results. It throws when a check failed or
 * errored, and skips when every check skipped. When only some checks skipped (some of their cases
 * did not run), it passes with a warning that lists them.
 */
function checksReport(checks: readonly CheckResult[]): TestReport {
  const failed = checks.filter(({ outcome }) => outcome === 'fail' || outcome === 'error');
  if (failed.length > 0) {
    const head = `${failed.length} of ${checks.length} set checks failed`;
    throw new Error([head, ...checks.map(checkLine)].join('\n'));
  }
  const skipped = checks.filter(({ outcome }) => outcome === 'skip');
  if (skipped.length === 0) return { status: 'pass' };
  const lines = skipped.map(checkLine).join('; ');
  return skipped.length === checks.length
    ? { status: 'skip', message: lines }
    : { status: 'pass', warning: lines };
}

/** The case reason, then the failing scores and the error of each trial, one per line. */
function failedCaseMessage(reason: string, trials: readonly TrialResult[]): string {
  const lines = trials.flatMap(({ attempt, scores, error }) => [
    ...scores
      .filter((score) => !score.pass)
      .map((score) => `trial ${attempt}: ${score.name}: ${score.reason ?? `value ${score.value}`}`),
    ...(error ? [`trial ${attempt}: ${error.name}: ${error.message}`] : []),
  ]);
  return [reason, ...lines.map((line) => `  ${line}`)].join('\n');
}

/**
 * The case reason. When the last trial error has a stack or a cause, they follow after a blank
 * line, so that the test output also points at the subject, not only at the adapter.
 */
function erroredCaseMessage(reason: string, trials: readonly TrialResult[]): string {
  const error = trials.findLast((trial) => trial.error)?.error;
  const details = error?.stack === undefined ? [] : [error.stack];
  for (let cause = error?.cause; cause; cause = cause.cause) {
    details.push(`Caused by: ${cause.stack ?? `${cause.name}: ${cause.message}`}`);
  }
  return details.length > 0 ? [reason, '', ...details].join('\n') : reason;
}

function checkLine({ name, outcome, reason }: CheckResult): string {
  return `${CHECK_MARK[outcome]} ${name}: ${outcome}${reason ? ` — ${reason}` : ''}`;
}
