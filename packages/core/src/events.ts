import { toErrorInfo } from './errors.js';
import type {
  CaseOutcome,
  CheckResult,
  ErrorInfo,
  RunSummary,
  TrialPolicy,
  TrialResult,
} from './types.js';

/** Bump on a breaking change to an event shape. Adding an optional field is not breaking. */
export const SCHEMA_VERSION = 1;

interface EventBase {
  schemaVersion: typeof SCHEMA_VERSION;
  runId: string;
  /** ISO 8601. */
  time: string;
}

export interface RunStarted extends EventBase {
  type: 'RunStarted';
  evalName: string;
  dataset: { id: string; hash: string; size: number };
  library: { name: string; version: string };
  policy: Required<TrialPolicy>;
  labels: Record<string, string>;
}

export interface CaseStarted extends EventBase {
  type: 'CaseStarted';
  caseId: string;
  tags: readonly string[];
}

export interface TrialStarted extends EventBase {
  type: 'TrialStarted';
  caseId: string;
  attempt: number;
}

export interface TrialCompleted extends EventBase, Omit<TrialResult, 'attachments'> {
  type: 'TrialCompleted';
  caseId: string;
}

export interface AttachmentAdded extends EventBase {
  type: 'Attachment';
  caseId: string;
  attempt: number;
  name: string;
  value: unknown;
}

export interface CaseCompleted extends EventBase {
  type: 'CaseCompleted';
  caseId: string;
  outcome: CaseOutcome;
  reason?: string;
  passes: number;
  failures: number;
  errors: number;
}

export interface CheckCompleted extends EventBase, CheckResult {
  type: 'CheckCompleted';
}

export interface RunCompleted extends EventBase {
  type: 'RunCompleted';
  summary: RunSummary;
}

export type TrialkitEvent =
  | RunStarted
  | CaseStarted
  | TrialStarted
  | TrialCompleted
  | AttachmentAdded
  | CaseCompleted
  | CheckCompleted
  | RunCompleted;

/** The event without the fields that the run adds to every event. */
export type EventInput = TrialkitEvent extends infer T
  ? T extends TrialkitEvent
    ? Omit<T, keyof EventBase>
    : never
  : never;

export interface Reporter {
  onEvent(event: TrialkitEvent): void | Promise<void>;
  /** Called once, after the last event. */
  close?(): void | Promise<void>;
}

/**
 * Sends events to reporters. Each reporter gets events in order, but the run does not wait for a
 * slow reporter. A reporter error is recorded and never changes an outcome.
 */
export class EventBus {
  readonly #runId: string;
  readonly #queues: { reporter: Reporter; done: Promise<void> }[];
  readonly #errors: ErrorInfo[] = [];

  constructor(runId: string, reporters: readonly Reporter[]) {
    this.#runId = runId;
    this.#queues = reporters.map((reporter) => ({ reporter, done: Promise.resolve() }));
  }

  emit(input: EventInput): void {
    const event = {
      schemaVersion: SCHEMA_VERSION,
      runId: this.#runId,
      time: new Date().toISOString(),
      ...input,
    } as TrialkitEvent;
    for (const queue of this.#queues) {
      queue.done = queue.done.then(() => queue.reporter.onEvent(event)).catch(this.#record);
    }
  }

  /** Waits for every reporter, closes them, and returns the errors they threw. */
  async close(): Promise<ErrorInfo[]> {
    await Promise.all(
      this.#queues.map(({ reporter, done }) =>
        done.then(() => reporter.close?.()).catch(this.#record),
      ),
    );
    return this.#errors;
  }

  #record = (error: unknown): void => {
    this.#errors.push(toErrorInfo(error));
  };
}
