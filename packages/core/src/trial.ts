import { misuse } from './brands.js';
import { failureReason, isFailure, isMisuse, isSkipSignal, toErrorInfo } from './errors.js';
import { eventText, NotJson, RUN_LEVELS } from './json.js';
import { RUN_ATTACHMENT, startRecorder, type TrialRecorder } from './recorder.js';
import { parseScore } from './score.js';
import { describeValue } from './text.js';
import type { TrialInput, TrialSkipped } from './trial-types.js';
import type {
  ErrorInfo,
  EvalCase,
  EvalDefinition,
  Score,
  Scorer,
  Task,
  TrialContext,
  TrialResult,
} from './types.js';

/** Why the input of a task call is not JSON when reading it threw an error of the user. */
const UNREADABLE = 'the value could not be read';

/**
 * A trial that ended its case in `error`: no other trial of the case starts, and the case has the
 * outcome `error`, whatever the counted trials decided. The test form gives it when the runner
 * refuses what the trial did (for example `expect.soft`).
 */
export interface TrialStopped {
  stopped: TrialResult;
}

export type TrialEnd = TrialResult | TrialSkipped | TrialStopped;

/**
 * What the work of a trial decides: the outcome and the scores, or an error that ends the case. A
 * `fail` has `error` when the task threw a value that is not about infrastructure: no scorer ran.
 */
export type TrialVerdict =
  | { outcome: 'pass' | 'fail'; scores: Score[]; error?: ErrorInfo }
  | { stop: Error };

/** What the work of a trial gets from the trial. */
export interface TrialFrame {
  readonly ctx: TrialContext;
  readonly scorerCtx: TrialContext;
  /** True after the trial ended, for example at its time limit. Work after that changes nothing. */
  readonly ended: boolean;
  /** Marks the completion of the trial work before its promise reactions run. */
  finishWork(): void;
  /**
   * Calls the task with the input and the trial context. When the call settles while the trial
   * runs, it records the attachment `run`: `{ input, output }` when the task returned (the output
   * as it is when it is JSON, else its `describeValue` text), `{ input }` when it threw. A task that
   * called `ctx.skip` records nothing, and so does a call that was still running when the trial ended.
   */
  call<I, O>(task: Task<I, O>, input: I): Promise<O>;
}

/** The time limit of a trial and its abort: it keeps the end of work that settled before them. */
interface Deadline {
  /** Aborts the work of the trial: at the time limit, when the outer signal aborts, or at `close()`. */
  readonly controller: AbortController;
  /** True when the work settled before an abort. */
  readonly workSettled: boolean;
  /** True when the time limit aborted the work. */
  readonly timedOut: boolean;
  /** Aborts the work when the time limit has passed, also when synchronous work kept the timer from firing. */
  expire(): void;
  /** Marks the end of the work, before its promise reactions run. */
  onSettled(): void;
  /** Stops the timer and aborts what still runs. */
  close(): void;
}

/** Bounds the trial and preserves work that settled before a later abort or timer callback. */
function startDeadline(
  signal: AbortSignal,
  timeoutMs: number,
  { clock, started }: TrialInput<unknown, unknown>['origin'],
  onCut: TrialInput<unknown, unknown>['onCut'],
  expireRun: TrialInput<unknown, unknown>['expireRun'],
): Deadline {
  const controller = new AbortController();
  let workSettled = false;
  let timedOut = false;
  const onAbort = () => {
    if (workSettled || controller.signal.aborted) return;
    controller.abort(signal.reason);
    onCut?.();
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });

  // A plain timer keeps the process alive; capture its matching clear function before work starts.
  const { setTimeout: startTimer, clearTimeout: clearTimer } = globalThis;
  const timeout = () => {
    if (workSettled || controller.signal.aborted) return;
    timedOut = true;
    controller.abort(new Error(`trial timed out after ${timeoutMs} ms`));
  };
  const expire = () => {
    expireRun?.();
    if (clock.now() - started > timeoutMs) timeout();
  };
  const onSettled = () => {
    if (workSettled) return;
    expire();
    workSettled = !controller.signal.aborted;
  };
  const timer = startTimer(timeout, timeoutMs);
  return {
    controller,
    expire,
    onSettled,
    get workSettled() {
      return workSettled;
    },
    get timedOut() {
      return timedOut;
    },
    close() {
      clearTimer(timer);
      signal.removeEventListener('abort', onAbort);
      controller.abort(new Error('the trial ended'));
    },
  };
}

/** What the work of the trial gets: the contexts, the end of the trial, and the task call. */
function trialFrame(recorder: TrialRecorder, deadline: Deadline): TrialFrame {
  const { ctx } = recorder;
  // The work of the trial sees the trial as over as soon as its signal aborts (a timeout, the run
  // signal), not only when `runTrial` ends it: code that runs between the two must not start a task.
  const over = () => recorder.ended || deadline.controller.signal.aborted;
  return {
    ctx,
    scorerCtx: recorder.scorerCtx,
    finishWork: deadline.onSettled,
    get ended() {
      deadline.expire();
      return over();
    },
    call<CallInput, Output>(task: Task<CallInput, Output>, taskInput: CallInput): Promise<Output> {
      deadline.expire();
      if (over()) return Promise.reject(deadline.controller.signal.reason);
      let call: Promise<Output>;
      try {
        call = Promise.resolve(task(taskInput, ctx));
      } catch (error) {
        call = Promise.reject(error);
      }
      // The handlers run when the task settles, before the work that awaits the call goes on, so
      // the attachment comes after the task's own attachments and before `TrialCompleted`.
      return call.then(
        (output) => {
          if (!over()) {
            recorder.attach(RUN_ATTACHMENT, {
              input: runInput(taskInput, false),
              output: runOutput(output),
            });
          }
          deadline.expire();
          return output;
        },
        (error: unknown) => {
          if (!(over() || isSkipSignal(error)))
            recorder.attach(RUN_ATTACHMENT, { input: runInput(taskInput, true) });
          deadline.expire();
          throw error;
        },
      );
    },
  };
}

/**
 * Runs one trial: makes the trial context, bounds the work with the time limit and the signal, and
 * records the result. `work` decides the outcome: `scoreTask` for the definition form, the test body
 * for the test form. A value that `work` throws ends the trial in `error` (`work` turns a failure of
 * quality into a `fail` verdict itself, see `isFailure`), and a skip signal ends it in `TrialSkipped`.
 */
export async function runTrial<I, E>(
  input: TrialInput<I, E>,
  work: (frame: TrialFrame) => Promise<TrialVerdict>,
): Promise<TrialEnd> {
  const { trial, timeoutMs, origin } = input;
  const deadline = startDeadline(input.signal, timeoutMs, origin, input.onCut, input.expireRun);
  const { controller, onSettled } = deadline;
  const recorder = startRecorder(input, controller.signal);
  const result: TrialResult = {
    trial,
    outcome: 'error',
    scores: [],
    durationMs: 0,
    attachments: recorder.attachments,
  };
  let stopped = false;
  try {
    let pending: Promise<TrialVerdict>;
    try {
      pending = work(trialFrame(recorder, deadline));
    } catch (error) {
      onSettled();
      throw error;
    }
    const verdict = await untilAborted(pending, controller.signal, onSettled);
    stopped = 'stop' in verdict;
    applyVerdict(result, verdict);
  } catch (error) {
    if (isSkipSignal(error) && deadline.workSettled) return recorder.skipped(error.message);
    const reason =
      !deadline.workSettled && controller.signal.aborted ? controller.signal.reason : error;
    result.error = deadline.timedOut
      ? { name: 'TimeoutError', message: `trial timed out after ${timeoutMs} ms` }
      : toErrorInfo(reason);
    result.errorClass = isMisuse(reason) ? 'misuse' : 'infrastructure';
  } finally {
    recorder.end();
    // Work that outlives the trial stops with it, including a scorer's pending model call.
    deadline.close();
  }
  // The clock of the start of the trial also checks synchronous work that blocked the timer.
  // Fake timers installed by the body replace `performance` and could make the duration negative.
  result.durationMs = Math.max(0, origin.clock.now() - origin.started);
  recorder.fill(result);
  return stopped ? { stopped: result } : result;
}

/** Records the verdict of the work in the result of the trial. */
function applyVerdict(result: TrialResult, verdict: TrialVerdict): void {
  if ('stop' in verdict) {
    result.error = toErrorInfo(verdict.stop);
    result.errorClass = isMisuse(verdict.stop) ? 'misuse' : 'infrastructure';
    return;
  }
  result.outcome = verdict.outcome;
  result.scores = verdict.scores;
  if (verdict.error !== undefined) result.error = verdict.error;
}

/**
 * The work of a trial in the definition form: the task, then its scorers, which run at the same
 * time. A value that the task throws and that is not about infrastructure (`isFailure`) is a `fail`
 * with that error and no score: there is no output to score. When the trial ended while the task
 * ran (its time limit, an abort), no scorer starts: nobody reads the verdict, and a judge call
 * would cost tokens that the run no longer counts.
 */
export async function scoreTask<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  evalCase: EvalCase<I, E>,
  frame: TrialFrame,
): Promise<TrialVerdict> {
  try {
    let output: O;
    try {
      output = await frame.call(definition.task, evalCase.input);
    } catch (error) {
      if (!isFailure(error)) throw error;
      return { outcome: 'fail', scores: [], error: toErrorInfo(error) };
    }
    if (frame.ended) return { outcome: 'pass', scores: [] };
    const args = { evalCase, output, ctx: frame.scorerCtx, spans: frame.ctx.spans };
    const scores = await Promise.all(
      definition.scorers.map(async (scorer) => {
        if (frame.ended) throw frame.ctx.signal.reason;
        let result: unknown;
        try {
          result = await scorer.score(args);
        } catch (error) {
          if (!isFailure(error)) throw error;
          return thrownScore(scorer, error);
        }
        return checkedScore(scorer, result);
      }),
    );
    return { outcome: scores.every((score) => score.pass) ? 'pass' : 'fail', scores };
  } finally {
    frame.finishWork();
  }
}

/** Rejects with the abort reason as soon as the signal aborts, even if the work ignores it. */
export function untilAborted<T>(
  work: T | PromiseLike<T>,
  signal: AbortSignal,
  onSettled?: () => void,
): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () => reject(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  void Promise.resolve(work)
    .then(
      (value) => {
        onSettled?.();
        resolve(value);
      },
      (error: unknown) => {
        onSettled?.();
        reject(error);
      },
    )
    .finally(() => signal.removeEventListener('abort', onAbort));
  return promise;
}

/**
 * Validates a scorer's result and records it under the scorer's own name and version. A result that
 * is not valid throws a `TypeError` that marks a mistake in the scorer (`misuse`).
 */
export function checkedScore<I, O, E>(scorer: Scorer<I, O, E>, result: unknown): Score {
  const parsed = parseScore(result, 'unit');
  if ('problem' in parsed) {
    throw misuse(new TypeError(`scorer "${scorer.name}" returned ${parsed.problem}`));
  }
  return { name: scorer.name, version: scorer.version, ...parsed.score };
}

/**
 * The score of a scorer that threw a value that is not about infrastructure (`isFailure`), for
 * example a `TypeError` on output of the wrong kind: it does not pass, its value is 0, and its
 * reason is the message of the value.
 */
export function thrownScore<I, O, E>(scorer: Scorer<I, O, E>, error: unknown): Score {
  return {
    name: scorer.name,
    version: scorer.version,
    value: 0,
    pass: false,
    reason: failureReason(error),
  };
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
 * The input in the attachment `run`, a snapshot as `ctx.attach` makes one. A case without an input
 * (`undefined`) records none. The task can change its input. When the task returned and made it
 * something that JSON cannot hold, that is a mistake in the use of trialkit (`misuse`). When the
 * task threw, its error stays the result, so the input is recorded as `not JSON: <reason>`. A value
 * that throws while core reads it (a `toJSON` that throws) has the reason `the value could not be
 * read`.
 */
function runInput(input: unknown, taskThrew: boolean): unknown {
  if (input === undefined) return undefined;
  try {
    return JSON.parse(eventText(input, RUN_LEVELS));
  } catch (error) {
    const reason = error instanceof NotJson ? error.reason : UNREADABLE;
    if (taskThrew) return `not JSON: ${reason}`;
    throw misuse(new TypeError(`run: the input must be JSON: ${reason}`));
  }
}

/**
 * The output in the attachment `run`, a snapshot: as it is when an event can hold it, else its text.
 * A task that returns nothing records `null`, as `ctx.attach` records `undefined`.
 */
function runOutput(output: unknown): unknown {
  if (output === undefined) return null;
  try {
    return JSON.parse(eventText(output, RUN_LEVELS));
  } catch (error) {
    if (error instanceof NotJson) return describeValue(output);
    throw error;
  }
}
