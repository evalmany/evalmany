// What a runner adapter does with the results of a run: the report of each test, and the lines that
// fail the suite when it closes. `createSuite` and `createTestSuite` use them. They are in their own
// module so that a shared fixture can test them without a run. They use only ECMAScript.
import { skippedWhileRunning } from './checks.js';
import { failureReason, isMisuse, quietInfrastructureError } from './errors.js';
import { formatLogs, SKIPPED_LOGS, type SkippedLogs } from './logs.js';
import { hidden, read } from './marks.js';
import type {
  CaseOutcome,
  CaseResult,
  CheckResult,
  ErrorInfo,
  EvalCase,
  RunResult,
  RunSummary,
  TrialResult,
} from './types.js';

/**
 * What the runner does with a test. `pass`: the test passes, and the `warning`, if there is one, is a
 * note for the person who reads the result. `skip`: the test skips, with `message` as the note. A
 * runner that cannot skip a test that is running passes it and shows the note instead. `fail`: the
 * test throws `error`. The test of a case also has `case`: the outcome of the case and its trial
 * counts (`2/3 trials passed`), which the runner shows for every case test.
 */
export type TestReport = (
  | { status: 'pass'; warning?: string }
  | { status: 'skip'; message: string }
  | { status: 'fail'; error: Error }
) & { case?: { outcome: CaseOutcome; trials: string; logs?: string[] } };

/** What a case report needs besides the result of the case. */
export interface ReportContext {
  /** How many counted trials must pass, for the verdict in the message of a failed or errored case. */
  needs: number;
  /**
   * The stack frames of the call that declared the suite (`evalSuite(...)` or `describeEval(...)`).
   * A failure that has no frames in the user's code gets them, so the runner points at that call.
   */
  declared: string;
}

const CHECK_MARK: Record<CheckResult['outcome'], string> = {
  pass: '✓',
  fail: '✗',
  error: '!',
  skip: '-',
};

/** A line of a V8 stack trace that is a frame. */
const FRAME = /^\s+at /;

/** A line about partial set checks names at most this many cases, and says how many more there are. */
const LISTED = 5;

/** The line of `problems` about a token budget that counted nothing. */
export const NO_USAGE = 'tokenBudget set but the task reported no usage: call ctx.addUsage';

/**
 * The trial counts of a case: `<passes>/<passes + failures> trials passed`, then `, 1 error` or
 * `, <n> errors` when some trials ended in `error`, then `, needs <k>` when `needs` is given.
 */
export function trialCounts(
  passes: number,
  failures: number,
  errors: number,
  needs?: number,
): string {
  const counted = `${passes}/${passes + failures} trials passed`;
  const errored = errors === 0 ? '' : `, ${errors} ${errors === 1 ? 'error' : 'errors'}`;
  return `${counted}${errored}${needs === undefined ? '' : `, needs ${needs}`}`;
}

/**
 * What the test of a case does with its result. A case that failed or ended in `error` makes the
 * test fail: `error` always fails the test, so an infrastructure problem never looks like a pass or
 * a skip. `failure` is the error of the test form for a failed case: the assertion error of its last
 * failing trial (see `testFormFailure`).
 */
export function caseReport(
  result: CaseResult,
  context: ReportContext,
  failure?: Error,
): TestReport {
  const reason = result.reason ?? result.outcome;
  const logs = result.outcome === 'fail' || result.outcome === 'error' ? caseLogs(result) : [];
  const shown = {
    case: {
      outcome: result.outcome,
      trials: trialCounts(result.passes, result.failures, result.errors),
      ...(logs.length > 0 && { logs }),
    },
  };
  switch (result.outcome) {
    case 'pass':
      return { status: 'pass', ...shown };
    case 'xpass':
      return { status: 'pass', warning: reason, ...shown };
    case 'fail':
      return { status: 'fail', error: failure ?? failedCaseError(result, context), ...shown };
    case 'error':
      return { status: 'fail', error: erroredCaseError(result, context), ...shown };
    case 'xfail':
      return { status: 'skip', message: `xfail: ${reason}`, ...shown };
    case 'skip':
      return { status: 'skip', message: reason, ...shown };
  }
}

function caseLogs(result: CaseResult): string[] {
  const lines: string[] = [];
  let remaining = 4096;
  const skipped = (result as CaseResult & { [SKIPPED_LOGS]?: SkippedLogs })[SKIPPED_LOGS];
  const trials = skipped === undefined ? result.trials : [...result.trials, skipped];
  for (const trial of trials) {
    for (const line of formatLogs(trial.attachments)) {
      const text = `trial ${trial.trial}: ${line}`;
      if (text.length + 1 > remaining) {
        lines.push('More logs omitted; see source JSONL');
        return lines;
      }
      lines.push(text);
      remaining -= text.length + 1;
    }
  }
  return lines;
}

/**
 * The error of the test form for a failed case: the error that the body of its last failing trial
 * threw (an assertion error, the error of a score, an error of the app), so that the runner prints
 * its diff and the frame of the `expect`, `score` or `throw`. Its message starts with the trial
 * counts and the verdict, then its own message, and then one line for each other trial that failed
 * or ended in `error`. The error keeps its stack, with the new message on top.
 */
export function testFormFailure(result: CaseResult, needs: number, error: unknown): Error {
  const last = result.trials.findLast((trial) => trial.outcome === 'fail');
  const head = trialCounts(result.passes, result.failures, result.errors, needs);
  const lines = result.trials.flatMap((trial) => {
    if (trial === last) return [];
    const text = otherTrialText(trial);
    // One line each: the first line of a message that has several, as Jest's matchers write them.
    return text === undefined ? [] : [`  trial ${trial.trial}: ${text.split('\n', 1)[0]}`];
  });
  return withMessage(error, [`${head}; ${failureReason(error)}`, ...lines].join('\n'));
}

/** What a trial other than the last failing one adds to the message of its case, if anything. */
function otherTrialText(trial: TrialResult): string | undefined {
  if (trial.outcome === 'error') {
    return trial.error && `${trial.error.name}: ${trial.error.message}`;
  }
  if (trial.outcome === 'fail') {
    return trial.scores.find((score) => score.name === 'assert')?.reason ?? '';
  }
  return undefined;
}

/**
 * Why a trial failed, for the reason of its case: `<scorer name>: <reason>` of its first score that
 * does not pass (`value <n>` when the score has no reason), or `<name>: <message>` of the error that
 * its task threw (`isFailure`). `undefined` for a trial with neither.
 */
export function failureDetail({ scores, error }: TrialResult): string | undefined {
  const failed = scores.find((score) => !score.pass);
  if (failed !== undefined) return `${failed.name}: ${failed.reason ?? `value ${failed.value}`}`;
  return error === undefined ? undefined : `${error.name}: ${error.message}`;
}

/**
 * What the test of the set checks does with their results. It throws when a check failed or
 * errored, and skips when every check skipped. When only some checks skipped (some of their cases
 * did not run), it passes with a warning that lists them. `declared` gives the failure the stack of
 * the call that declared the suite.
 */
export function checksReport(checks: readonly CheckResult[], declared: string): TestReport {
  const failed = checks.filter(({ outcome }) => outcome === 'fail' || outcome === 'error');
  if (failed.length > 0) {
    const head = `${failed.length} of ${checks.length} set checks failed`;
    return {
      status: 'fail',
      error: declaredError([head, ...checks.map(checkLine)].join('\n'), declared),
    };
  }
  const skipped = checks.filter(({ outcome }) => outcome === 'skip');
  if (skipped.length === 0) return { status: 'pass' };
  const lines = skipped.map(checkLine).join('; ');
  return skipped.length === checks.length
    ? { status: 'skip', message: lines }
    : { status: 'pass', warning: lines };
}

/** What `problems` needs to know about the suite besides the result of the run. */
export interface CloseContext {
  /** The cases of the eval: a case with a skip mark never makes a set check partial. */
  cases: readonly Pick<EvalCase<unknown, unknown>, 'id' | 'skip'>[];
  /** The `tokenBudget` option of the run, when it has one. */
  tokenBudget?: number | undefined;
  /** Whether the runner's set checks test already reported the check results. Default: true. */
  checksStarted?: boolean | undefined;
}

/**
 * What fails the suite after the tests, one line each, in this order (adapter-reports.json pins the
 * texts in both languages):
 *
 * - an error that a reporter threw;
 * - a run that stopped early;
 * - a run in which cases ran but none ran to a verdict (`pass`, `fail`, `xfail` or `xpass`), for
 *   example when every case skipped, and nothing else failed. No test fails for a skipped case, so
 *   without this line such a run would pass. A failed test says enough. A run with no case at all
 *   has no such line: a name filter chose the `set checks` test alone, and its test skips;
 * - failed or errored set checks whose runner test did not run;
 * - set checks that are partial because cases skipped while they ran (`ctx.skip`, `filter`, the
 *   token budget): a set check skipped, and a case without a skip mark has the outcome `skip`. A
 *   case that did not start (a name filter, `it.skip`) does not count: the person who ran the
 *   tests chose that;
 * - a `tokenBudget` that counted no token while trials ran: it counts only `ctx.addUsage`, so it
 *   could stop nothing.
 */
export function problems(
  {
    reporterErrors,
    summary,
    cases,
    checks,
  }: Pick<RunResult, 'reporterErrors' | 'summary' | 'cases' | 'checks'>,
  { cases: dataset, tokenBudget, checksStarted = true }: CloseContext,
): string[] {
  const lines = reporterErrors.map(({ name, message }) => `reporter error: ${name}: ${message}`);
  if (summary.stoppedBy !== undefined) {
    lines.push(`run stopped early by ${summary.stoppedBy}: not every case ran to a verdict`);
  }
  if (noVerdict(summary)) lines.push('no case ran to a verdict');
  if (!checksStarted) {
    lines.push(
      ...checks.filter(({ outcome }) => outcome === 'fail' || outcome === 'error').map(checkLine),
    );
  }
  const partial = skippedWhileRunning(cases, checks, dataset);
  if (partial !== undefined) {
    const names = partial.skipped.map(({ caseId, reason }) =>
      reason ? `"${caseId}" (${reason})` : `"${caseId}"`,
    );
    lines.push(
      `set checks are partial: ${names.length} of ${partial.counted} cases skipped while they ran: ${listed(names)}. A set check over part of the cases is not a pass. Make the cases run, or mark them \`skip\` in the dataset.`,
    );
  }
  const { inputTokens, outputTokens } = summary.usage;
  const tried = Object.values(summary.cases).reduce((sum, count) => sum + count, 0);
  if (tokenBudget !== undefined && inputTokens + outputTokens === 0 && tried > summary.cases.skip) {
    lines.push(NO_USAGE);
  }
  return lines;
}

/**
 * True when cases ran, none ran to a verdict, and no case or set check failed and the run did not
 * stop early: then nothing else says that the run checked nothing.
 */
function noVerdict({ cases, checks, stoppedBy }: RunSummary): boolean {
  const failed = cases.fail + cases.error + checks.fail + checks.error;
  const ran = Object.values(cases).reduce((sum, count) => sum + count, 0);
  const verdicts = cases.pass + cases.fail + cases.xfail + cases.xpass;
  return failed === 0 && stoppedBy === undefined && ran > 0 && verdicts === 0;
}

/** The first names, and how many more there are. */
function listed(names: readonly string[]): string {
  const first = names.slice(0, LISTED).join(', ');
  return names.length <= LISTED ? first : `${first} and ${names.length - LISTED} more`;
}

/**
 * The stack frames of the caller of `caller`, without the first line: the place in the user's code
 * that called `evalSuite` or `describeEval`. Empty where the runtime cannot cut the stack there.
 */
export function callerFrames(caller: (...args: never[]) => unknown): string {
  const holder: { stack?: string } = {};
  Error.captureStackTrace?.(holder, caller);
  return framesOf(holder.stack ?? '');
}

/**
 * The error of a case of the definition form that failed: the trial counts and the verdict, why
 * the last failing trial failed (`failureDetail`), and then the failing scores and the error of
 * each trial, one per line. When the task of the last failing trial threw, the error has the stack
 * frames of that throw and its cause, so the runner points at the `throw` in the task. Else it has
 * the frames of the call that declared the suite: a failing score has no frame in the user's code.
 */
function failedCaseError(result: CaseResult, { needs, declared }: ReportContext): Error {
  const { passes, failures, errors, trials } = result;
  const last = trials.findLast((trial) => trial.outcome === 'fail');
  const detail = last && failureDetail(last);
  const lines = trials.flatMap(({ trial, scores, error }) => [
    ...scores
      .filter((score) => !score.pass)
      .map((score) => `trial ${trial}: ${score.name}: ${score.reason ?? `value ${score.value}`}`),
    ...(error ? [`trial ${trial}: ${error.name}: ${error.message}`] : []),
  ]);
  const head = `${trialCounts(passes, failures, errors, needs)}${detail ? `; ${detail}` : ''}`;
  const message = [head, ...lines.map((line) => `  ${line}`)].join('\n');
  const thrown = last?.error;
  if (thrown?.stack === undefined) return declaredError(message, declared);
  const failure = new Error(message, thrown.cause && { cause: errorFrom(thrown.cause) });
  failure.stack = withFrames(`Error: ${message}`, framesOf(thrown.stack) || declared);
  return failure;
}

/**
 * The short error of a case that ended in `error`: one line, `<counts>, needs <k>; <reason>`, then
 * the stack frames of the error of the last trial without its first line again, and its cause as
 * `cause`, so the runner prints each thing once and points at the task's `throw`. A last trial that
 * did not err (an abort came after it) gives no frames and no cause: an earlier error that a later
 * trial superseded is not the reason, so nothing of it is shown. Its brand is quiet, so the runner
 * prints no block of extra properties. When the error of the last trial is a mistake in the use of
 * trialkit (`misuse`), the error has the class of that error (`TypeError`), not the name
 * `InfrastructureError`: nothing is wrong with the infrastructure.
 */
function erroredCaseError(result: CaseResult, { needs, declared }: ReportContext): Error {
  const { passes, failures, errors, trials } = result;
  const message = `${trialCounts(passes, failures, errors, needs)}; ${result.reason ?? result.outcome}`;
  const last = trials.at(-1);
  const info = last?.outcome === 'error' ? last.error : undefined;
  const frames = info?.stack === undefined ? '' : framesOf(info.stack);
  const error =
    info !== undefined && isMisuse(info)
      ? misuseError(info.name, message)
      : quietInfrastructureError(message, info?.cause && errorFrom(info.cause));
  error.stack = withFrames(`${error.name}: ${message}`, frames || declared);
  return error;
}

/** A plain error of the class of a misuse error: a `TypeError`, a `RangeError`, or an `Error`. */
function misuseError(name: string, message: string): Error {
  if (name === 'TypeError') return new TypeError(message);
  if (name === 'RangeError') return new RangeError(message);
  return new Error(message);
}

/** An `Error` with the message and the stack frames of the call that declared the suite. */
function declaredError(message: string, declared: string): Error {
  const error = new Error(message);
  if (declared !== '') error.stack = withFrames(`Error: ${message}`, declared);
  return error;
}

/** A native error from what a trial recorded about an error, with its stack and its causes. */
function errorFrom({ name, message, stack, cause }: ErrorInfo): Error {
  const error = new Error(message, cause && { cause: errorFrom(cause) });
  if (name !== 'Error') Object.defineProperty(error, 'name', hidden(name));
  error.stack = stack ?? `${name}: ${message}`;
  return error;
}

/**
 * The error with a new message. Its stack gets the new message in place of the old one, because
 * Jest and Node.js print the stack. An error that does not take a new message (a frozen object) is
 * replaced by an `Error` with the same frames.
 */
function withMessage(error: unknown, message: string): Error {
  const stack = read(error, 'stack');
  try {
    const target = error as Error;
    const header = `${read(error, 'name')}: ${read(error, 'message')}`;
    target.message = message;
    if (typeof stack === 'string') {
      target.stack = stack.startsWith(header)
        ? `${target.name}: ${message}${stack.slice(header.length)}`
        : withFrames(`${target.name}: ${message}`, framesOf(stack));
    }
    if (target.message === message) return target;
  } catch {
    // A frozen error, or a getter or a setter that throws: use a new error below.
  }
  return declaredError(message, typeof stack === 'string' ? framesOf(stack) : '');
}

/** The lines of a stack from its first frame on, without the lines of the message before them. */
function framesOf(stack: string): string {
  const lines = stack.split('\n');
  const first = lines.findIndex((line) => FRAME.test(line));
  return first === -1 ? '' : lines.slice(first).join('\n');
}

function withFrames(header: string, frames: string): string {
  return frames === '' ? header : `${header}\n${frames}`;
}

function checkLine({ name, outcome, reason }: CheckResult): string {
  return `${CHECK_MARK[outcome]} ${name}: ${outcome}${reason ? ` — ${reason}` : ''}`;
}
