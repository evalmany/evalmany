// A trial context for a unit test, outside a run. It uses only ECMAScript and web APIs, so it runs
// in every runtime. The package exports this file as `@trialkit/core/testing`.
import { EventBus } from './events.js';
import { startRecorder } from './recorder.js';
import type { Attachment, TokenUsage, TrialContext, TrialResult } from './types.js';
import {
  optionNames,
  rejectUnknownKeys,
  requireText,
  validatePositiveInteger,
  validateSignal,
} from './validate.js';

export interface TrialContextOptions {
  /** The id of the case: a non-empty string. Default: `'case'`. */
  caseId?: string | undefined;
  /** The number of the trial: a positive integer. Default: 1. */
  trial?: number | undefined;
  /** The signal of the trial. Default: a signal that never aborts. */
  signal?: AbortSignal | undefined;
}

/** A trial context that keeps what the code under test recorded through it. */
export interface TestTrialContext extends TrialContext {
  /** The values of `attach` and the entries of `log` (named `trialkit.log.v1`), in call order. */
  readonly attachments: readonly Attachment[];
  /** The sum of the usage that `addUsage` added, as a trial records it. Absent before a call. */
  readonly usage: TokenUsage | undefined;
  /** The last value of each name that `metric` recorded. */
  readonly metrics: Readonly<Record<string, number>>;
}

const OPTIONS = optionNames<TrialContextOptions>({ caseId: true, trial: true, signal: true });

/**
 * A trial context for a unit test of a custom scorer or task, outside a run. Each call checks its
 * arguments as in a trial (`attach`, `log`, `span`, `addUsage`, `metric`, `traceId`), and `skip`
 * throws. The context keeps what the code gave it in `attachments`, `usage` and `metrics`. A value
 * of an option that is `undefined` or `null` is not given; a wrong value, and a key that is not an
 * option, throw.
 */
export function trialContext(options: TrialContextOptions = {}): TestTrialContext {
  rejectUnknownKeys('trialContext', options, OPTIONS);
  const caseId = options.caseId ?? 'case';
  const trial = options.trial ?? 1;
  const signal = options.signal ?? new AbortController().signal;
  requireText('trialContext: caseId', caseId);
  validatePositiveInteger('trialContext: trial', trial);
  validateSignal(signal, 'trialContext: signal');
  const clock = globalThis.performance;
  const recorder = startRecorder(
    {
      evalCase: { id: caseId, input: undefined },
      trial,
      bus: new EventBus('', []),
      origin: { clock, started: clock.now() },
    },
    signal,
  );
  const recorded = (): Partial<TrialResult> => {
    const result = {} as TrialResult;
    recorder.fill(result);
    return result;
  };
  return Object.create(recorder.ctx, {
    attachments: { get: () => recorder.attachments },
    usage: { get: () => recorded().usage },
    metrics: { get: () => ({ ...recorded().metrics }) },
  });
}
