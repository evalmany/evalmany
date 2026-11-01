import { isSkipSignal, skipSignal, toErrorInfo } from './errors.js';
import type { EventBus } from './events.js';
import { ATTACHMENT_LEVELS, eventProblem } from './json.js';
import { parseScore } from './score.js';
import type {
  Attachment,
  EvalCase,
  EvalDefinition,
  Score,
  Scorer,
  TokenUsage,
  TrialContext,
  TrialResult,
} from './types.js';
import { describeValue } from './util.js';

export interface TrialInput<I, O, E> {
  definition: EvalDefinition<I, O, E>;
  evalCase: EvalCase<I, E>;
  attempt: number;
  /** Aborts the trial from outside: the run signal, combined with the signal of the case if it has one. */
  signal: AbortSignal;
  timeoutMs: number;
  bus: EventBus;
}

/** What `runTrial` returns when the subject or a scorer called `ctx.skip`. */
export interface TrialSkipped {
  skip: string;
  /** The tokens that the trial used before it skipped. They count toward the run; no trial result records them. */
  usage: Required<TokenUsage>;
}

/** Runs the subject once and scores its output. Returns `TrialSkipped` when a call of `ctx.skip` ended the trial. */
export async function runTrial<I, O, E>(
  input: TrialInput<I, O, E>,
): Promise<TrialResult | TrialSkipped> {
  const { definition, evalCase, attempt, signal, timeoutMs, bus } = input;
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  // A plain timer, not AbortSignal.timeout: that one does not keep the process alive, so a run
  // outside a test runner would exit before a hung trial times out.
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`trial timed out after ${timeoutMs} ms`));
  }, timeoutMs);

  // A subject that ignores the signal can still call ctx after the trial ended; those calls do nothing.
  let ended = false;
  const attachments: Attachment[] = [];
  const usage: Required<TokenUsage> = { inputTokens: 0, outputTokens: 0 };
  const metrics: Record<string, number> = {};
  const ctx: TrialContext = {
    caseId: evalCase.id,
    attempt,
    signal: controller.signal,
    attach(name, value) {
      if (ended) return;
      if (typeof name !== 'string') {
        throw new TypeError(`ctx.attach: name must be a string, got ${describeValue(name)}`);
      }
      const recorded = value === undefined ? null : value;
      // Check the value where the subject calls `attach`, so that its line is in the stack. A
      // reporter that met a value that JSON cannot hold would fail at the event, later, and the file
      // would end before `RunCompleted`.
      const problem = eventProblem(recorded, ATTACHMENT_LEVELS);
      if (problem !== undefined) {
        throw new TypeError(
          `ctx.attach: the value of ${describeValue(name)} must be JSON: ${problem}`,
        );
      }
      attachments.push({ name, value: recorded });
      bus.emit({ type: 'Attachment', caseId: evalCase.id, attempt, name, value: recorded });
    },
    addUsage({ inputTokens = 0, outputTokens = 0 }) {
      if (ended) return;
      // `typeof` first: `'5' + 0` is text, and `+` throws for an object without a prototype or a Symbol.
      const valid =
        typeof inputTokens === 'number' &&
        typeof outputTokens === 'number' &&
        inputTokens >= 0 &&
        outputTokens >= 0 &&
        Number.isFinite(inputTokens + outputTokens);
      if (!valid) {
        throw new RangeError(
          `addUsage: token counts must be finite and >= 0, got ${describeValue(inputTokens)}, ${describeValue(outputTokens)}`,
        );
      }
      usage.inputTokens += Math.round(inputTokens);
      usage.outputTokens += Math.round(outputTokens);
    },
    metric(name, value) {
      if (ended) return;
      if (!Number.isFinite(value)) {
        throw new RangeError(
          `metric ${describeValue(name)}: ${describeValue(value)} is not a finite number`,
        );
      }
      metrics[name] = value;
    },
    skip(reason) {
      throw skipSignal(reason);
    },
  };
  // `traceId` looks like a plain property to the subject. A value that is not a string would make
  // the TrialCompleted event invalid, so the setter refuses it, as `addUsage` and `metric` refuse
  // their input. After the trial ended, a late assignment does nothing.
  let traceId: string | undefined;
  Object.defineProperty(ctx, 'traceId', {
    enumerable: true,
    get: () => traceId,
    set(value: unknown) {
      if (ended) return;
      if (value !== undefined && typeof value !== 'string') {
        throw new TypeError(`ctx.traceId must be a string, got ${describeValue(value)}`);
      }
      traceId = value;
    },
  });

  const started = performance.now();
  const result: TrialResult = { attempt, outcome: 'error', scores: [], durationMs: 0, attachments };
  try {
    const output = await untilAborted(definition.subject(evalCase.input, ctx), controller.signal);
    const args = { evalCase, output, ctx };
    result.scores = await untilAborted(
      Promise.all(
        definition.scorers.map(async (scorer) => checkedScore(scorer, await scorer.score(args))),
      ),
      controller.signal,
    );
    result.outcome = result.scores.every((score) => score.pass) ? 'pass' : 'fail';
  } catch (error) {
    if (isSkipSignal(error)) return { skip: error.message, usage: { ...usage } };
    result.error = timedOut
      ? { name: 'TimeoutError', message: `trial timed out after ${timeoutMs} ms` }
      : toErrorInfo(error);
  } finally {
    ended = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    // Work that outlives the trial stops with it, for example the model call of a scorer whose
    // sibling threw. Nobody would count its usage: the trial has ended.
    controller.abort(new Error('the trial ended'));
  }

  result.durationMs = performance.now() - started;
  if (usage.inputTokens > 0 || usage.outputTokens > 0) result.usage = usage;
  if (Object.keys(metrics).length > 0) result.metrics = metrics;
  if (ctx.traceId !== undefined) result.traceId = ctx.traceId;
  return result;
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

/** Validates a scorer's result and records it under the scorer's own name and version. */
function checkedScore<I, O, E>(scorer: Scorer<I, O, E>, result: unknown): Score {
  const parsed = parseScore(result, 'unit');
  if ('problem' in parsed)
    throw new TypeError(`scorer "${scorer.name}" returned ${parsed.problem}`);
  return { name: scorer.name, version: scorer.version, ...parsed.score };
}
