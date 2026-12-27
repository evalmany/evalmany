import { misuse } from './brands.js';
import { skipSignal } from './errors.js';
import type { EventInput } from './events.js';
import { ATTACHMENT_LEVELS, eventText, freezeRecorded, NotJson } from './json.js';
import { LOG_ATTACHMENT, numberLog, snapshotLog } from './logs.js';
import { type Span, validateSpan } from './spans.js';
import { describeValue, errorMessage } from './text.js';
import type { PendingTrialResult, TrialEnd, TrialInput } from './trial-types.js';
import type { Attachment, TokenUsage, TrialContext } from './types.js';
import { UsageTotals } from './usage.js';

/** The attachment that records each call of the task: `{ input, output }`. `ctx.attach` refuses the name. */
export const RUN_ATTACHMENT = 'run';

/** What one trial records through its context: attachments, logs, spans, usage, metrics and the trace id. */
export interface TrialRecorder {
  readonly ctx: TrialContext;
  /** The context of the scorers: `ctx`, except that the usage it reports is the usage of the scorers. */
  readonly scorerCtx: TrialContext;
  readonly attachments: Attachment[];
  /** True after `end()`. A task that ignores the signal can still call `ctx`; those calls do nothing. */
  readonly ended: boolean;
  readonly settleAttachments: TrialEnd['settleAttachments'];
  /** Records an attachment that core made and emits its event. */
  attach(name: string, value: unknown): void;
  end(): void;
  readonly usage: UsageTotals;
  readonly metrics: Readonly<Record<string, number>>;
  /** Writes the diagnostics to the result, whether counted or skipped. */
  fill(result: PendingTrialResult): void;
}

/** Starts what one trial records. `trialContext` of `@evalmany/core/testing` uses it outside a run. */
export function startRecorder<I, E>(
  {
    evalCase,
    trial,
    bus,
    origin,
    redact,
  }: Pick<TrialInput<I, E>, 'evalCase' | 'trial' | 'bus' | 'origin' | 'redact'>,
  signal: AbortSignal,
): TrialRecorder {
  let ended = false;
  const attachments: Attachment[] = [];
  const publication =
    redact === undefined
      ? undefined
      : {
          redact,
          shown: [] as Attachment[],
          deferred: [] as {
            event: Extract<EventInput, { type: 'AttachmentAdded' }>;
            time: number;
            index: number;
          }[],
        };
  const spans: Span[] = [];
  const spanIds = new Set<string>();
  let spanBytes = 2;
  // A getter in a span can call `ctx.span`: that call would check ids and bytes that the outer call
  // is about to change.
  let readingSpan = false;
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
  const usage = new UsageTotals();
  const metrics: Record<string, number> = Object.create(null);
  let traceId: string | undefined;
  const attach = (name: string, value: unknown) => {
    const attachment = Object.freeze({ name, value: freezeRecorded(value) });
    attachments.push(attachment);
    const event = { type: 'AttachmentAdded', caseId: evalCase.id, trial, name, value } as const;
    if (publication === undefined) bus.emit(event);
    else if (name === RUN_ATTACHMENT) {
      publication.deferred.push({ event, time: bus.clock.now(), index: publication.shown.length });
      publication.shown.push(attachment);
    } else {
      const recorded = publication.redact.record(event);
      publication.shown.push({ name, value: recorded.value });
      bus.emit(recorded);
    }
  };
  const ctx: TrialContext = {
    caseId: evalCase.id,
    trial,
    signal,
    attach(name, value) {
      if (ended) return;
      attach(name, checkedAttachment(name, value));
    },
    log(message, data) {
      if (ended) return;
      const snapshot = snapshotLog(message, data);
      const offsetMs = Math.round(Math.max(0, origin.clock.now() - origin.started) * 1000) / 1000;
      const checked = numberLog(snapshot, logCount + 1, offsetMs, logBytes);
      logCount++;
      logBytes = checked.bytes;
      attach(LOG_ATTACHMENT, checked.entry);
    },
    span(value) {
      if (ended) return;
      if (readingSpan) {
        throw misuse(
          new TypeError(
            'ctx.span: called from a getter of the span that another ctx.span call is reading; record each span from the task',
          ),
        );
      }
      readingSpan = true;
      try {
        const checked = validateSpan(value, spanIds, spanBytes);
        spans.push(checked.span);
        spanIds.add(checked.span.spanId);
        spanBytes = checked.bytes;
      } finally {
        readingSpan = false;
      }
    },
    get spans() {
      return spanView;
    },
    addUsage(value) {
      if (ended) return;
      usage.addTask(value);
    },
    metric(name, value) {
      if (ended) return;
      metrics[checkedMetric(name, value)] = value;
    },
    skip(reason) {
      if (typeof reason !== 'string') {
        throw misuse(
          new TypeError(`ctx.skip: reason must be a string, got ${describeValue(reason)}`),
        );
      }
      throw skipSignal(reason);
    },
  };
  // `traceId` looks like a plain property to the task. A value that is not a string would make
  // the TrialCompleted event invalid, so the setter refuses it, as `addUsage` and `metric` refuse
  // their input. After the trial ended, a late assignment does nothing.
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
      usage.addScorer(value);
    },
  });
  return {
    ctx,
    scorerCtx,
    attachments,
    settleAttachments:
      publication === undefined
        ? undefined
        : (outcome) => {
            const { deferred, redact: policy, shown } = publication;
            for (const { event, time, index } of deferred) {
              const recorded = policy.record(event, outcome);
              shown[index] = { name: recorded.name, value: recorded.value };
              bus.emit(recorded, time);
            }
            return shown;
          },
    get ended() {
      return ended;
    },
    attach,
    end() {
      ended = true;
    },
    usage,
    metrics,
    fill(result) {
      if (spans.length > 0) result.spans = Object.freeze([...spans]);
      if (Object.keys(metrics).length > 0) result.metrics = metrics;
      if (traceId !== undefined) result.traceId = traceId;
    },
  };
}

/** The name of a metric, after the checks of `ctx.metric`. */
function checkedMetric(name: unknown, value: unknown): string {
  if (typeof name !== 'string') {
    throw misuse(new TypeError(`ctx.metric: name must be a string, got ${describeValue(name)}`));
  }
  if (!Number.isFinite(value)) {
    throw misuse(
      new RangeError(
        `metric ${describeValue(name)}: ${describeValue(value)} is not a finite number`,
      ),
    );
  }
  return name;
}
/**
 * The value of `ctx.attach` as the event records it (`undefined` becomes `null`). Throws a
 * `TypeError` that marks a mistake in the use of evalmany (`misuse`) for a name or a value that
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
  try {
    return JSON.parse(eventText(recorded, ATTACHMENT_LEVELS)) as unknown;
  } catch (error) {
    const reason = error instanceof NotJson ? error.reason : errorMessage(error);
    throw misuse(
      new TypeError(`ctx.attach: the value of ${describeValue(name)} must be JSON: ${reason}`),
    );
  }
}
