import { isSkipSignal, skipSignal, toErrorInfo } from './errors.js';
import type { EventBus } from './events.js';
import type {
  Attachment,
  EvalCase,
  EvalDefinition,
  Score,
  Scorer,
  ScoreValue,
  TokenUsage,
  TrialContext,
  TrialResult,
} from './types.js';

export interface TrialInput<I, O, E> {
  definition: EvalDefinition<I, O, E>;
  evalCase: EvalCase<I, E>;
  attempt: number;
  runSignal: AbortSignal;
  timeoutMs: number | undefined;
  bus: EventBus;
}

/** Runs the subject once and scores its output. Returns `{ skip }` when the case called `ctx.skip`. */
export async function runTrial<I, O, E>(
  input: TrialInput<I, O, E>,
): Promise<TrialResult | { skip: string }> {
  const { definition, evalCase, attempt, runSignal, timeoutMs, bus } = input;
  const controller = new AbortController();
  const onRunAbort = () => controller.abort(runSignal.reason);
  if (runSignal.aborted) onRunAbort();
  else runSignal.addEventListener('abort', onRunAbort, { once: true });
  // A plain timer, not AbortSignal.timeout: that one does not keep the process alive, so a run
  // outside a test runner would exit before a hung trial times out.
  let timedOut = false;
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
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
      const recorded = value === undefined ? null : value;
      attachments.push({ name, value: recorded });
      bus.emit({ type: 'Attachment', caseId: evalCase.id, attempt, name, value: recorded });
    },
    addUsage({ inputTokens = 0, outputTokens = 0 }) {
      if (ended) return;
      if (!(Number.isFinite(inputTokens + outputTokens) && inputTokens >= 0 && outputTokens >= 0)) {
        throw new RangeError(
          `addUsage: token counts must be finite and >= 0, got ${inputTokens}, ${outputTokens}`,
        );
      }
      usage.inputTokens += Math.round(inputTokens);
      usage.outputTokens += Math.round(outputTokens);
    },
    metric(name, value) {
      if (ended) return;
      if (!Number.isFinite(value))
        throw new RangeError(`metric "${name}": ${value} is not a finite number`);
      metrics[name] = value;
    },
    skip(reason) {
      throw skipSignal(reason);
    },
  };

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
    if (isSkipSignal(error)) return { skip: error.message };
    result.error = timedOut
      ? { name: 'TimeoutError', message: `trial timed out after ${timeoutMs} ms` }
      : toErrorInfo(error);
  } finally {
    ended = true;
    clearTimeout(timer);
    runSignal.removeEventListener('abort', onRunAbort);
  }

  result.durationMs = performance.now() - started;
  if (usage.inputTokens > 0 || usage.outputTokens > 0) result.usage = usage;
  if (Object.keys(metrics).length > 0) result.metrics = metrics;
  if (ctx.traceId !== undefined) result.traceId = ctx.traceId;
  return result;
}

/** Rejects with the abort reason as soon as the signal aborts, even if the work ignores it. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const onAbort = () => reject(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  return promise;
}

/** Validates a scorer's result and records it under the scorer's own name and version. */
function checkedScore<I, O, E>(
  scorer: Scorer<I, O, E>,
  { value, pass, reason, data }: ScoreValue,
): Score {
  if (!(typeof value === 'number' && value >= 0 && value <= 1)) {
    throw new TypeError(`scorer "${scorer.name}" returned value ${value}; it must be from 0 to 1`);
  }
  if (typeof pass !== 'boolean') {
    throw new TypeError(`scorer "${scorer.name}" returned pass ${pass}; it must be a boolean`);
  }
  return {
    name: scorer.name,
    version: scorer.version,
    value,
    pass,
    ...(reason !== undefined && { reason }),
    ...(data !== undefined && { data }),
  };
}
