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
  const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
  const signal = timeout ? AbortSignal.any([runSignal, timeout]) : runSignal;
  const attachments: Attachment[] = [];
  const usage: Required<TokenUsage> = { inputTokens: 0, outputTokens: 0 };

  const ctx: TrialContext = {
    caseId: evalCase.id,
    attempt,
    signal,
    attach(name, value) {
      attachments.push({ name, value });
      bus.emit({ type: 'Attachment', caseId: evalCase.id, attempt, name, value });
    },
    addUsage({ inputTokens = 0, outputTokens = 0 }) {
      usage.inputTokens += inputTokens;
      usage.outputTokens += outputTokens;
    },
    skip(reason) {
      throw skipSignal(reason);
    },
  };

  const started = performance.now();
  const result: TrialResult = { attempt, outcome: 'error', scores: [], durationMs: 0, attachments };
  try {
    const output = await untilAborted(definition.subject(evalCase.input, ctx), signal);
    const args = { evalCase, output, ctx };
    result.scores = await untilAborted(
      Promise.all(
        definition.scorers.map(async (scorer) => checkedScore(scorer, await scorer.score(args))),
      ),
      signal,
    );
    result.outcome = result.scores.every((score) => score.pass) ? 'pass' : 'fail';
  } catch (error) {
    if (isSkipSignal(error)) return { skip: error.message };
    result.error =
      timeout?.aborted && !runSignal.aborted
        ? { name: 'TimeoutError', message: `trial timed out after ${timeoutMs} ms` }
        : toErrorInfo(error);
  }

  result.durationMs = performance.now() - started;
  if (usage.inputTokens > 0 || usage.outputTokens > 0) result.usage = usage;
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

function checkedScore<I, O, E>(scorer: Scorer<I, O, E>, value: ScoreValue): Score {
  if (!(typeof value.value === 'number' && value.value >= 0 && value.value <= 1)) {
    throw new TypeError(
      `scorer "${scorer.name}" returned value ${value.value}; it must be from 0 to 1`,
    );
  }
  if (typeof value.pass !== 'boolean') {
    throw new TypeError(
      `scorer "${scorer.name}" returned pass ${value.pass}; it must be a boolean`,
    );
  }
  return { name: scorer.name, version: scorer.version, ...value };
}
