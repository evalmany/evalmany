import { failureReason, isFailure, isSkipSignal, skipSignal, toErrorInfo } from './errors.js';
import type { EventBus } from './events.js';
import { ATTACHMENT_LEVELS, eventProblem, RUN_LEVELS } from './json.js';
import { createLog, LOG_ATTACHMENT } from './logs.js';
import { misuse } from './marks.js';
import { parseScore } from './score.js';
import { type Span, validateSpan } from './spans.js';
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
import { UsageCounter } from './usage.js';
import { describeValue } from './util.js';

/** The attachment that records each call of the task: `{ input, output }`. `ctx.attach` refuses the name. */
export const RUN_ATTACHMENT = 'run';

export interface TrialInput<I, E> {
  evalCase: EvalCase<I, E>;
  trial: number;
  /** Aborts the trial from outside: the run signal, combined with the signal of the case if it has one. */
  signal: AbortSignal;
  timeoutMs: number;
  bus: EventBus;
  origin: { clock: { now(): number }; started: number };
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
  /**
   * Calls the task with the input and the trial context. When the call settles while the trial
   * runs, it records the attachment `run`: `{ input, output }` when the task returned (the output
   * as it is when it is JSON, else its `describeValue` text), `{ input }` when it threw. A task that
   * called `ctx.skip` records nothing, and so does a call that was still running when the trial ended.
   */
  call<I, O>(task: Task<I, O>, input: I): Promise<O>;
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
  const { evalCase, trial, signal, timeoutMs, bus, origin } = input;
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  // A plain timer, not AbortSignal.timeout: that one does not keep the process alive, so a run
  // outside a test runner would exit before a hung trial times out. The pair of functions of the
  // start of the trial: a body that installs fake timers during the trial gets a fake
  // `clearTimeout`, which cannot clear this timer.
  const { setTimeout: startTimer, clearTimeout: clearTimer } = globalThis;
  let timedOut = false;
  const timer = startTimer(() => {
    timedOut = true;
    controller.abort(new Error(`trial timed out after ${timeoutMs} ms`));
  }, timeoutMs);

  // A task that ignores the signal can still call ctx after the trial ended; those calls do nothing.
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
  const usage = new UsageCounter();
  const taskUsage = new UsageCounter();
  const scorerUsage = new UsageCounter();
  const usageBy = () =>
    scorerUsage.recorded
      ? {
          ...(taskUsage.recorded && { task: taskUsage.snapshot() }),
          scorers: scorerUsage.snapshot(),
        }
      : undefined;
  const metrics: Record<string, number> = Object.create(null);
  const attach = (name: string, value: unknown) => {
    attachments.push({ name, value });
    bus.emit({ type: 'Attachment', caseId: evalCase.id, trial, name, value });
  };
  const ctx: TrialContext = {
    caseId: evalCase.id,
    trial,
    signal: controller.signal,
    attach(name, value) {
      if (ended) return;
      attach(name, checkedAttachment(name, value));
    },
    log(message, data) {
      if (ended) return;
      const checked = createLog(
        message,
        data,
        logCount + 1,
        Math.max(0, origin.clock.now() - origin.started),
        logBytes,
      );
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
      taskUsage.add(value);
      usage.add(value);
    },
    metric(name, value) {
      if (ended) return;
      if (!Number.isFinite(value)) {
        throw misuse(
          new RangeError(
            `metric ${describeValue(name)}: ${describeValue(value)} is not a finite number`,
          ),
        );
      }
      metrics[name] = value;
    },
    skip(reason) {
      throw skipSignal(reason);
    },
  };
  // `traceId` looks like a plain property to the task. A value that is not a string would make
  // the TrialCompleted event invalid, so the setter refuses it, as `addUsage` and `metric` refuse
  // their input. After the trial ended, a late assignment does nothing.
  let traceId: string | undefined;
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
      scorerUsage.add(value);
      usage.add(value);
    },
  });

  // The work of the trial sees the trial as over as soon as its signal aborts (a timeout, the run
  // signal), not only when `runTrial` ends it: code that runs between the two must not start a task.
  const over = () => ended || controller.signal.aborted;
  const frame: TrialFrame = {
    ctx,
    scorerCtx,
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
          if (!over()) attach(RUN_ATTACHMENT, { input: taskInput, output: runOutput(output) });
          return output;
        },
        (error: unknown) => {
          if (!(over() || isSkipSignal(error))) attach(RUN_ATTACHMENT, { input: taskInput });
          throw error;
        },
      );
    },
  };

  // The clock of the start of the trial, as the timer: fake timers that the body installs replace
  // `performance`, and their time would make the duration negative.
  const { clock, started } = origin;
  const result: TrialResult = { trial, outcome: 'error', scores: [], durationMs: 0, attachments };
  let stopped = false;
  try {
    const verdict = await untilAborted(work(frame), controller.signal);
    stopped = 'stop' in verdict;
    applyVerdict(result, verdict);
  } catch (error) {
    if (isSkipSignal(error)) {
      const by = usageBy();
      return {
        skip: error.message,
        attachments,
        usage: usage.snapshot(),
        ...(by !== undefined && { usageBy: by }),
      };
    }
    result.error = timedOut
      ? { name: 'TimeoutError', message: `trial timed out after ${timeoutMs} ms` }
      : toErrorInfo(error);
  } finally {
    ended = true;
    clearTimer(timer);
    signal.removeEventListener('abort', onAbort);
    // Work that outlives the trial stops with it, for example the model call of a scorer whose
    // sibling threw. Nobody would count its usage: the trial has ended.
    controller.abort(new Error('the trial ended'));
  }

  result.durationMs = Math.max(0, clock.now() - started);
  if (usage.visible) result.usage = usage.snapshot();
  const by = usageBy();
  if (by !== undefined) result.usageBy = by;
  if (spans.length > 0) result.spans = spanView;
  if (Object.keys(metrics).length > 0) result.metrics = metrics;
  if (ctx.traceId !== undefined) result.traceId = ctx.traceId;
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
  const problem = eventProblem(recorded, ATTACHMENT_LEVELS);
  if (problem !== undefined) {
    throw misuse(
      new TypeError(`ctx.attach: the value of ${describeValue(name)} must be JSON: ${problem}`),
    );
  }
  return recorded;
}

/**
 * The work of a trial in the definition form: the task, then its scorers, which run at the same
 * time. A value that the task throws and that is not about infrastructure (`isFailure`) is a `fail`
 * with that error and no score: there is no output to score.
 */
export async function scoreTask<I, O, E>(
  definition: EvalDefinition<I, O, E>,
  evalCase: EvalCase<I, E>,
  frame: TrialFrame,
): Promise<TrialVerdict> {
  let output: O;
  try {
    output = await frame.call(definition.task, evalCase.input);
  } catch (error) {
    if (!isFailure(error)) throw error;
    return { outcome: 'fail', scores: [], error: toErrorInfo(error) };
  }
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
}

/** Rejects with the abort reason as soon as the signal aborts, even if the work ignores it. */
export function untilAborted<T>(work: T | PromiseLike<T>, signal: AbortSignal): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () => reject(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  void Promise.resolve(work)
    .then(resolve, reject)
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
 * The output in the attachment `run`: as it is when an event can hold it, else its text. A task that
 * returns nothing records `null`, as `ctx.attach` records `undefined`.
 */
function runOutput(output: unknown): unknown {
  if (output === undefined) return null;
  return eventProblem(output, RUN_LEVELS) === undefined ? output : describeValue(output);
}
