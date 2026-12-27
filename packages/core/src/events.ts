import { toErrorInfo } from './errors.js';
import { copyInput } from './json.js';
import type { ResolvedPolicy } from './policy.js';
import type {
  CaseOutcome,
  CheckResult,
  ErrorInfo,
  RunSummary,
  SampleOptions,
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

/** The first event of a run: what it runs and under which settings. */
export interface RunStarted extends EventBase {
  type: 'RunStarted';
  /** The form that supplied the work. Absent in older recordings. */
  form?: 'definition' | 'test';
  evalName: string;
  dataset: { id: string; hash: string; size: number };
  library: { name: string; version: string };
  policy: ResolvedPolicy;
  labels: Record<string, string>;
  /** The planned case sample, present when configured, even if no case was dropped. */
  sample?: SampleOptions & { total: number; ids: readonly string[] };
  /**
   * The `config` option of the run, as JSON, after any redaction. Absent when the run was given none.
   */
  config?: Record<string, unknown>;
  /** `sha256:` and the SHA-256 of the canonical JSON of the original config. Present when `config` is. */
  configHash?: string;
}

/** A case was admitted to run. A run guard can still stop it before its first trial. */
export interface CaseStarted extends EventBase {
  type: 'CaseStarted';
  caseId: string;
  tags: readonly string[];
}

/** A trial began. Trials count from 1. */
export interface TrialStarted extends EventBase {
  type: 'TrialStarted';
  caseId: string;
  trial: number;
}

/** A trial ended. Its attachments arrive as `AttachmentAdded` events. */
export interface TrialCompleted extends EventBase, Omit<TrialResult, 'attachments'> {
  type: 'TrialCompleted';
  caseId: string;
}

/** Named JSON data that a trial recorded (`ctx.attach`, the `run` attachment, `ctx.log`). */
export interface AttachmentAdded extends EventBase {
  type: 'AttachmentAdded';
  caseId: string;
  trial: number;
  name: string;
  value: unknown;
}

/** A case ended with an outcome. `skip` can end a case that has no verdict. */
export interface CaseCompleted extends EventBase {
  type: 'CaseCompleted';
  caseId: string;
  /** Tags of a sampled case when it completed without a `CaseStarted` event. */
  tags?: readonly string[];
  outcome: CaseOutcome;
  reason?: string;
  passes: number;
  failures: number;
  errors: number;
  /** The hash of the input of a case that started, as `CaseResult.inputHash`. */
  inputHash?: string;
  /** The runner selector for the case, absent in programmatic runs. */
  test?: {
    runner: 'vitest' | 'jest' | 'node-test' | 'pytest';
    file: string;
    name: string;
    ancestors?: readonly string[];
    exact?: boolean;
    selectorMatches?: number;
  };
}

/** A set check has its result. */
export interface CheckCompleted extends EventBase, CheckResult {
  type: 'CheckCompleted';
}

/** The last event of a run, with its summary. */
export interface RunCompleted extends EventBase {
  type: 'RunCompleted';
  summary: RunSummary;
  /** Cases with a recorded start and no completion when the run closed. */
  openCaseIds?: readonly string[];
}

/** One line of the JSON Lines history; `type` tells the shape. */
export type EvalmanyEvent =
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
export type EventInput = DistributiveOmit<EvalmanyEvent, keyof EventBase>;

/**
 * Receives the events of a run in order. A reporter shared by several runs gets all of them, so keep
 * state per `runId`.
 */
export interface Reporter {
  /** The optional signal abandons this run's delivery when its drain deadline expires. */
  onEvent(event: EvalmanyEvent, signal?: AbortSignal): void | Promise<void>;
  /** Called once per run after its last event, unless the event queue times out first. */
  close?(): void | Promise<void>;
}

interface Queue {
  reporter: Reporter;
  done: Promise<void>;
  failed: boolean;
  abort: AbortController;
}

/**
 * Sends events to reporters in order. The run does not wait for a reporter, but they share one
 * thread: an `onEvent` that blocks it (a synchronous call) delays the trials, and their time limits
 * go on. A reporter that throws gets no more events but is still closed. A queue that times out
 * cannot be closed in order, so it is not closed later. At most one error per reporter is
 * recorded; errors never change an outcome.
 */
export class EventBus {
  readonly #runId: string;
  readonly #queues: Queue[];
  readonly #errors: ErrorInfo[] = [];
  // A local type: `typeof performance` makes the declaration file name `import("perf_hooks")`.
  readonly clock: { now(): number; readonly timeOrigin: number } = globalThis.performance;
  // Bound: Deno refuses a timer function called with another `this` ("Illegal invocation").
  readonly #startTimer = globalThis.setTimeout.bind(globalThis);
  readonly #clearTimer = globalThis.clearTimeout.bind(globalThis);
  #closed = false;
  #finishing = false;

  constructor(runId: string, reporters: readonly Reporter[]) {
    this.#runId = runId;
    this.#queues = reporters.map((reporter) => ({
      reporter,
      done: Promise.resolve(),
      failed: false,
      abort: new AbortController(),
    }));
  }

  get hasReporters(): boolean {
    return this.#queues.length > 0;
  }

  /** Stop accepting work events; queued events, checks and the terminal event still drain. */
  finishWork(): void {
    this.#finishing = true;
  }

  /**
   * Sends a detached copy to each reporter. After `close()`, events are dropped. A run with
   * no reporter builds no event: a large dataset would spend its time on events nobody reads.
   */
  emit(input: EventInput, started?: number): void {
    if (this.#closed || !this.hasReporters) return;
    if (this.#finishing && input.type !== 'CheckCompleted' && input.type !== 'RunCompleted') return;
    const event = {
      schemaVersion: SCHEMA_VERSION,
      runId: this.#runId,
      time: new Date(this.clock.timeOrigin + (started ?? this.clock.now())).toISOString(),
      ...input,
    } as EvalmanyEvent;
    for (const queue of this.#queues) {
      queue.done = queue.done
        .then(() =>
          queue.failed ? undefined : queue.reporter.onEvent(copyInput(event), queue.abort.signal),
        )
        .catch((error: unknown) => this.#fail(queue, error));
    }
  }

  /** Waits at most timeoutMs for each reporter's queued events and close, and records errors. */
  async close(timeoutMs: number): Promise<ErrorInfo[]> {
    this.#closed = true;
    await Promise.all(
      this.#queues.map(async (queue) => {
        let expired = false;
        const closed = queue.done
          .then(() => (expired ? undefined : queue.reporter.close?.()))
          .catch((error: unknown) => this.#fail(queue, error));
        const { promise: deadline, resolve } = Promise.withResolvers<void>();
        const timer = this.#startTimer(() => {
          expired = true;
          const error = new Error(`reporter did not settle within ${timeoutMs} ms`);
          this.#fail(queue, error);
          queue.abort.abort(error);
          resolve();
        }, timeoutMs);
        try {
          await Promise.race([closed, deadline]);
        } finally {
          this.#clearTimer(timer);
        }
      }),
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
