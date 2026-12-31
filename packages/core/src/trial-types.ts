import type { EventBus } from './events.js';
import type { RunRedaction } from './redaction.js';
import type { Attachment, EvalCase, TrialOutcome, TrialResult } from './types.js';
import type { TrialUsage } from './usage.js';

/** Mutable until the run accepts and publishes the trial. */
export type PendingTrialResult = { -readonly [Field in keyof TrialResult]: TrialResult[Field] };

export interface TrialInput<I, E> {
  evalCase: EvalCase<I, E>;
  trial: number;
  /** The run signal, with the cutoff owned by its guard. */
  signal: AbortSignal;
  /** The separate caller signal of this case, when supplied. */
  caseSignal?: AbortSignal | undefined;
  timeoutMs: number;
  bus: EventBus;
  redact?: RunRedaction | undefined;
  origin: { clock: { now(): number }; started: number };
  /** Called when the run signal cuts unsettled trial work before any other cutoff. */
  onCut?: () => void;
  /** Called when a case signal cuts unsettled trial work before any other cutoff. */
  onCaseCut?: (caseId: string) => void;
  /** Observes the run's caller when a case abort is visible before run notification. */
  observeCaller?: () => void;
  /** Observes run cancellation and, in the same clock check, any earlier run deadline. */
  expireRun?: (now: number, noLaterThan: number) => void;
}

/** Private handoff: one set of diagnostics, including for a skip later refused at usage commit. */
export interface TrialEnd {
  readonly result: PendingTrialResult;
  readonly settleAttachments?:
    | ((outcome: TrialOutcome | 'skip') => readonly Attachment[])
    | undefined;
  readonly usage?: TrialUsage | undefined;
  readonly skip?: string | undefined;
  /** A case abort won this trial. A later run stop did not prevent its next trial. */
  readonly caseAborted?: boolean;
  /** Adapter refusal ends the case regardless of a verdict from earlier trials. */
  readonly refused?: boolean;
}
