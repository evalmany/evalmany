// What a runner adapter does with the results of a run: the report of each test, and the lines that
// fail the suite when it closes. `createSuite` (see `adapter.ts`) uses them. They are in their own
// module so that a shared fixture can test them without a run. They use only ECMAScript.
import { infrastructureError } from './errors.js';
import type { CaseResult, CheckResult, RunResult, TrialResult } from './types.js';

/**
 * What the runner does with a test that did not fail. `pass`: the test passes, and the `warning`, if
 * there is one, is a note for the person who reads the result. `skip`: the test skips, with
 * `message` as the note. A runner that cannot skip a test that is running passes it and shows the
 * note instead.
 */
export type TestReport = { status: 'pass'; warning?: string } | { status: 'skip'; message: string };

const CHECK_MARK: Record<CheckResult['outcome'], string> = {
  pass: '✓',
  fail: '✗',
  error: '!',
  skip: '-',
};

/**
 * What the test of a case does with its result. A case that failed or ended in `error` makes the
 * test throw: `error` always fails the test, so an infrastructure problem never looks like a pass
 * or a skip.
 */
export function caseReport(result: CaseResult): TestReport {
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
export function checksReport(checks: readonly CheckResult[]): TestReport {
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

/**
 * What fails the suite after the tests, one line each: an error that a reporter threw, a run that
 * stopped early, and a run in which cases ran but none ran to a verdict (`pass`, `fail`, `xfail` or
 * `xpass`), for example when every case skipped. No test fails for a skipped case, so without the
 * last line such a run would pass. A run that is not `ok` has no such line: its failed tests, or
 * the line about the early stop, say so already. A run with no case at all has none either: a name
 * filter chose the `set checks` test alone, and its test skips.
 */
export function problems({
  reporterErrors,
  summary,
}: Pick<RunResult, 'reporterErrors' | 'summary'>): string[] {
  const lines = reporterErrors.map(({ name, message }) => `reporter error: ${name}: ${message}`);
  if (summary.stoppedBy !== undefined) {
    lines.push(`run stopped early by ${summary.stoppedBy}: not every case ran to a verdict`);
  }
  const { pass, fail, xfail, xpass } = summary.cases;
  const ran = Object.values(summary.cases).reduce((sum, count) => sum + count, 0);
  if (summary.ok && ran > 0 && pass + fail + xfail + xpass === 0) {
    lines.push('no case ran to a verdict');
  }
  return lines;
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
