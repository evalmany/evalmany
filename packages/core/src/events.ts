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
  /**
   * The `config` option of the run, as JSON: a copy with the keys in the order of the caller.
   * Absent when the run was given none.
   */
  config?: Record<string, unknown>;
  /** `sha256:` and the SHA-256 of the canonical JSON of `config`. Present when `config` is. */
  configHash?: string;
}

export interface CaseStarted extends EventBase {
  type: 'CaseStarted';
  caseId: string;
  tags: readonly string[];
}

export interface TrialStarted extends EventBase {
  type: 'TrialStarted';
  caseId: string;
  trial: number;
}

export interface TrialCompleted extends EventBase, Omit<TrialResult, 'attachments'> {
  type: 'TrialCompleted';
  caseId: string;
}

export interface AttachmentAdded extends EventBase {
  type: 'Attachment';
  caseId: string;
  trial: number;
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
  /** The hash of the input of a case that started, as `CaseResult.inputHash`. */
  inputHash?: string;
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

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The event without the fields that the run adds to every event. */
export type EventInput = DistributiveOmit<TrialkitEvent, keyof EventBase>;

export interface Reporter {
  onEvent(event: TrialkitEvent): void | Promise<void>;
  /** Called once per run, after the run's last event. A reporter that several runs share gets one call per run. */
  close?(): void | Promise<void>;
}

interface Queue {
  reporter: Reporter;
  done: Promise<void>;
  failed: boolean;
}

/**
 * Sends events to reporters. Each reporter gets events in order, but the run does not wait for a
 * slow reporter. A reporter that throws is recorded once and gets no more events (it is still
 * closed, and a second error from its `close()` is not recorded); its error never changes an outcome.
 */
export class EventBus {
  readonly #runId: string;
  readonly #queues: Queue[];
  readonly #errors: ErrorInfo[] = [];
  readonly clock = globalThis.performance;
  #closed = false;

  constructor(runId: string, reporters: readonly Reporter[]) {
    this.#runId = runId;
    this.#queues = reporters.map((reporter) => ({
      reporter,
      done: Promise.resolve(),
      failed: false,
    }));
  }

  /**
   * Sends the event to every reporter. After `close()`, events are dropped. A run with no reporter
   * builds no event: a large dataset would spend its time on events that nobody reads.
   */
  emit(input: EventInput, started?: number): void {
    if (this.#closed || this.#queues.length === 0) return;
    const event = {
      schemaVersion: SCHEMA_VERSION,
      runId: this.#runId,
      time: new Date(this.clock.timeOrigin + (started ?? this.clock.now())).toISOString(),
      ...input,
    } as TrialkitEvent;
    for (const queue of this.#queues) {
      queue.done = queue.done
        .then(() => (queue.failed ? undefined : queue.reporter.onEvent(event)))
        .catch((error: unknown) => this.#fail(queue, error));
    }
  }

  /** Waits for every reporter, closes them, and returns the errors they threw: one at most per reporter. */
  async close(): Promise<ErrorInfo[]> {
    this.#closed = true;
    await Promise.all(
      this.#queues.map((queue) =>
        queue.done
          .then(() => queue.reporter.close?.())
          .catch((error: unknown) => this.#fail(queue, error)),
      ),
    );
    return [...this.#errors];
  }

  /** Records the first error of a reporter. A reporter that failed already adds no second error. */
  #fail(queue: Queue, error: unknown): void {
    if (queue.failed) return;
    queue.failed = true;
    this.#errors.push(toErrorInfo(error));
  }
}
