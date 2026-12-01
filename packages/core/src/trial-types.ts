import type { EventBus } from './events.js';
import type { Attachment, EvalCase, TokenUsage, TrialResult } from './types.js';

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
  /** Checks the run deadline before more work and when the trial work settles. */
  expireRun?: () => void;
}

/** What a trial gives when the task, a scorer or the test body called `ctx.skip`. */
export interface TrialSkipped {
  skip: string;
  /** The tokens that the trial used before it skipped. They count toward the run; no trial result records them. */
  usage?: TokenUsage;
  usageBy?: TrialResult['usageBy'];
  /** Attachments emitted before the skip, for runner diagnostics. */
  attachments: readonly Attachment[];
  metrics?: TrialResult['metrics'];
  traceId?: TrialResult['traceId'];
  spans?: TrialResult['spans'];
}
