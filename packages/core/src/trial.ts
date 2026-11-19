import { misuse } from './brands.js';
import { failureReason, isFailure, isSkipSignal, skipSignal, toErrorInfo } from './errors.js';
import type { EventBus } from './events.js';
import { ATTACHMENT_LEVELS, eventText, NotJson, RUN_LEVELS } from './json.js';
import { createLog, LOG_ATTACHMENT } from './logs.js';
import { parseScore } from './score.js';
import { type Span, validateSpan } from './spans.js';
import { describeValue, errorMessage } from './text.js';
import type {
  Attachment,
  ErrorInfo,
  EvalCase,
  EvalDefinition,
  Score,
  Scorer,
  Task,
  TokenUsage,
  TrialContext,
  TrialResult,
} from './types.js';
import { UsageTotals } from './usage.js';

/** The attachment that records each call of the task: `{ input, output }`. `ctx.attach` refuses the name. */
export const RUN_ATTACHMENT = 'run';

/** Why the input of a task call is not JSON when reading it threw an error of the user. */
const UNREADABLE = 'the value could not be read';

export interface TrialInput<I, E> {
  evalCase: EvalCase<I, E>;
  trial: number;
  /** Aborts the trial from outside: the run signal, combined with the signal of the case if it has one. */
  signal: AbortSignal;
  timeoutMs: number;
  bus: EventBus;
  origin: { clock: { now(): number }; started: number };
  /** Called when the abort of `signal` cuts the work of the trial: the work had not settled. */
  onCut?: () => void;
}

/** Why a trial of a runner adapter does not run when `setTimeout` is fake (`refusedForFakeTimers`). */
const FAKE_TIMERS =
  'fake timers do not work in an eval test: they stop the time limit of each trial (trialTimeoutMs), the only limit of the test; use real timers in the file of the eval (vi.useRealTimers(), jest.useRealTimers())';

/**
 * The end of a trial of a runner adapter that would start with fake timers, or `undefined` when
 * `setTimeout` is real. The adapter turned the runner's timeout off, so the time limit of the trial
 * is the only one, and fake timers would stop it: the trial does not run, and its case ends in
 * `error`. The error has no frame, so the test error gets those of the call that declared the suite.
 */
export function refusedForFakeTimers(trial: number): TrialStopped | undefined {
  if (!fakeTimers()) return undefined;
  const error = toErrorInfo(misuse(new TypeError(FAKE_TIMERS), ''));
  return {
    stopped: { trial, outcome: 'error', scores: [], durationMs: 0, error, attachments: [] },
  };
}

/** What a trial gives when the task, a scorer or the test body called `ctx.skip`. */
export interface TrialSkipped {
  skip: string;
  /** The tokens that the trial used before it skipped. They count toward the run; no trial result records them. */
  usage: TokenUsage;
  usageBy?: TrialResult['usageBy'];
  /** Attachments emitted before the skip, for runner diagnostics. */
  attachments: readonly Attachment[];
}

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

/** What one trial records through its context: attachments, logs, spans, usage, metrics and the trace id. */
export interface TrialRecorder {
  readonly ctx: TrialContext;
  /** The context of the scorers: `ctx`, except that the usage it reports is the usage of the scorers. */
  readonly scorerCtx: TrialContext;
  readonly attachments: Attachment[];
  /** True after `end()`. A task that ignores the signal can still call `ctx`; those calls do nothing. */
  readonly ended: boolean;
  /** Records an attachment that core made and emits its event. */
  attach(name: string, value: unknown): void;
  end(): void;
  /** Writes what the trial recorded into its result. */
  fill(result: TrialResult): void;
  /** The end of a trial that called `ctx.skip` with this reason. */
  skipped(reason: string): TrialSkipped;
}

/** Starts what one trial records. `trialContext` of `@trialkit/core/testing` uses it outside a run. */
export function startRecorder<I, E>(
  { evalCase, trial, bus, origin }: Pick<TrialInput<I, E>, 'evalCase' | 'trial' | 'bus' | 'origin'>,
  signal: AbortSignal,
): TrialRecorder {
  let ended = false;
  const attachments: Attachment[] = [];
  const spans: Span[] = [];
  let spanBytes = 2;
  let logCount = 0;
  let logBytes = 0;
  const refuseMutation = () => false;
  const spanView: readonly Span[] = new Proxy(spans, {
    set: refuseMutation,
    defineProperty: refuseMutation,
    deleteProperty: refuseMutation,
    setPrototypeOf: refuseMutation,
    preventExtensions: refuseMutation,
  });
  const usage = new UsageTotals();
  const metrics: Record<string, number> = Object.create(null);
  let traceId: string | undefined;
  const attach = (name: string, value: unknown) => {
    attachments.push({ name, value });
    bus.emit({ type: 'AttachmentAdded', caseId: evalCase.id, trial, name, value });
  };
  const ctx: TrialContext = {
    caseId: evalCase.id,
    trial,
    signal,
    attach(name, value) {
      if (ended) return;
      attach(name, checkedAttachment(name, value));
    },
    log(message, data) {
      if (ended) return;
      const offsetMs = Math.max(0, origin.clock.now() - origin.started);
      const checked = createLog(message, data, logCount + 1, offsetMs, logBytes);
      logCount++;
      logBytes = checked.bytes;
      attach(LOG_ATTACHMENT, checked.entry);
    },
    span(value) {
      if (ended) return;
      const checked = validateSpan(value, spans, spanBytes);
      spans.push(checked.span);
      spanBytes = checked.bytes;
    },
    get spans() {
      return spanView;
    },
    addUsage(value) {
      if (ended) return;
      usage.addTask(value);
    },
    metric(name, value) {
      if (ended) return;
      metrics[checkedMetric(name, value)] = value;
    },
    skip(reason) {
      if (typeof reason !== 'string') {
        throw misuse(
          new TypeError(`ctx.skip: reason must be a string, got ${describeValue(reason)}`),
        );
      }
      throw skipSignal(reason);
    },
  };
  // `traceId` looks like a plain property to the task. A value that is not a string would make
  // the TrialCompleted event invalid, so the setter refuses it, as `addUsage` and `metric` refuse
  // their input. After the trial ended, a late assignment does nothing.
  Object.defineProperty(ctx, 'traceId', {
    enumerable: true,
    get: () => traceId,
    set(value: unknown) {
      if (ended) return;
      if (value !== undefined && typeof value !== 'string') {
        throw misuse(new TypeError(`ctx.traceId must be a string, got ${describeValue(value)}`));
      }
      traceId = value;
    },
  });
  const scorerCtx: TrialContext = Object.create(ctx);
  Object.defineProperty(scorerCtx, 'addUsage', {
    value: (value: TokenUsage) => {
      if (ended) return;
      usage.addScorer(value);
    },
  });
  return {
    ctx,
    scorerCtx,
    attachments,
    get ended() {
      return ended;
    },
    attach,
    end() {
      ended = true;
    },
    fill(result) {
      if (usage.all.visible) result.usage = usage.all.snapshot();
      const by = usage.by();
      if (by !== undefined) result.usageBy = by;
      if (spans.length > 0) result.spans = Object.freeze([...spans]);
      if (Object.keys(metrics).length > 0) result.metrics = metrics;
      if (traceId !== undefined) result.traceId = traceId;
    },
    skipped(reason) {
      const by = usage.by();
      return {
        skip: reason,
        attachments,
        usage: usage.all.snapshot(),
        ...(by !== undefined && { usageBy: by }),
      };
    },
  };
}

/** The name of a metric, after the checks of `ctx.metric`. */
function checkedMetric(name: unknown, value: unknown): string {
  if (typeof name !== 'string') {
    throw misuse(new TypeError(`ctx.metric: name must be a string, got ${describeValue(name)}`));
  }
  if (!Number.isFinite(value)) {
    throw misuse(
      new RangeError(
        `metric ${describeValue(name)}: ${describeValue(value)} is not a finite number`,
      ),
    );
  }
  return name;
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
      return over();
    },
    call<CallInput, Output>(task: Task<CallInput, Output>, taskInput: CallInput): Promise<Output> {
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
  const deadline = startDeadline(input.signal, timeoutMs, origin, input.onCut);
  const { controller, onSettled } = deadline;
  const recorder = startRecorder(input, controller.signal);
  // The clock of the start of the trial, as the timer: fake timers that the body installs replace
  // `performance`, and their time would make the duration negative.
  // The same clock also checks synchronous work that blocked the timer.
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
  } finally {
    recorder.end();
    // Work that outlives the trial stops with it, including a scorer's pending model call.
    deadline.close();
  }
  result.durationMs = Math.max(0, origin.clock.now() - origin.started);
  recorder.fill(result);
  return stopped ? { stopped: result } : result;
}

/** Records the verdict of the work in the result of the trial. */
function applyVerdict(result: TrialResult, verdict: TrialVerdict): void {
  if ('stop' in verdict) {
    result.error = toErrorInfo(verdict.stop);
    return;
  }
  result.outcome = verdict.outcome;
  result.scores = verdict.scores;
  if (verdict.error !== undefined) result.error = verdict.error;
}

/**
 * The value of `ctx.attach` as the event records it (`undefined` becomes `null`). Throws a
 * `TypeError` that marks a mistake in the use of trialkit (`misuse`) for a name or a value that
 * the event cannot hold.
 */
function checkedAttachment(name: unknown, value: unknown): unknown {
  if (typeof name !== 'string') {
    throw misuse(new TypeError(`ctx.attach: name must be a string, got ${describeValue(name)}`));
  }
  if (name === RUN_ATTACHMENT) {
    throw misuse(
      new TypeError(
        `ctx.attach: the name "${RUN_ATTACHMENT}" is reserved for the input and output of each task call`,
      ),
    );
  }
  const recorded = value === undefined ? null : value;
  // Check the value where the task calls `attach`, so that its line is in the stack. A
  // reporter that met a value that JSON cannot hold would fail at the event, later, and the file
  // would end before `RunCompleted`.
  try {
    return JSON.parse(eventText(recorded, ATTACHMENT_LEVELS)) as unknown;
  } catch (error) {
    const reason = error instanceof NotJson ? error.reason : errorMessage(error);
    throw misuse(
      new TypeError(`ctx.attach: the value of ${describeValue(name)} must be JSON: ${reason}`),
    );
  }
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

// A Jest spy does not expose the clock of its wrapped function. Other methods installed by the same
// fake clock expose it, including the list of methods that clock replaced.
const CLOCK_SOURCES = [
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
  'Date',
  'performance',
] as const;

/**
 * Detects clock-marked fake timers, also through a Jest call-through spy when another method exposes
 * that clock. A mock marker alone is not enough: the spy may wrap a real timer. Legacy timers and a
 * fake timer whose clock is hidden on every installed method cannot be reliably detected. Never throws.
 */
function fakeTimers(): boolean {
  try {
    const timer = globalThis.setTimeout;
    if (hasClock(timer)) return true;
    if (!('_isMockFunction' in timer) || timer._isMockFunction !== true) return false;
    const getImplementation =
      'getMockImplementation' in timer ? timer.getMockImplementation : undefined;
    const implementation =
      typeof getImplementation === 'function' ? getImplementation.call(timer) : undefined;
    return anotherClockFakesTimeout(implementation);
  } catch {
    return false;
  }
}

function hasClock(value: object): boolean {
  const clock = 'clock' in value ? value.clock : undefined;
  return typeof clock === 'object' && clock !== null;
}

function anotherClockFakesTimeout(implementation: unknown): boolean {
  // Timer globals are runtime-dependent (for example, browsers need not have setImmediate).
  const globals = globalThis as unknown as Record<string, unknown>;
  for (const name of CLOCK_SOURCES) {
    if (clockFakesTimeout(globals[name], implementation)) return true;
  }
  return false;
}

function clockFakesTimeout(source: unknown, implementation: unknown): boolean {
  if ((typeof source !== 'object' || source === null) && typeof source !== 'function') return false;
  if (!('clock' in source)) return false;
  const otherClock = source.clock;
  if (typeof otherClock !== 'object' || otherClock === null || !('methods' in otherClock))
    return false;
  const original = '_setTimeout' in otherClock ? otherClock._setTimeout : undefined;
  return (
    Array.isArray(otherClock.methods) &&
    otherClock.methods.includes('setTimeout') &&
    implementation !== original
  );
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
