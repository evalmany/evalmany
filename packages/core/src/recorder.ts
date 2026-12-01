import { misuse } from './brands.js';
import { skipSignal } from './errors.js';
import { ATTACHMENT_LEVELS, eventText, freezeRecorded, NotJson } from './json.js';
import { createLog, LOG_ATTACHMENT } from './logs.js';
import { type Span, validateSpan } from './spans.js';
import { describeValue, errorMessage } from './text.js';
import type { TrialInput, TrialSkipped } from './trial-types.js';
import type { Attachment, TokenUsage, TrialContext, TrialResult } from './types.js';
import { UsageTotals, ZERO_USAGE } from './usage.js';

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
  /** Records an attachment that core made and emits its event. */
  attach(name: string, value: unknown): void;
  end(): void;
  /** Writes what the trial recorded into its result. */
  fill(result: TrialResult): void;
  /** The end of a trial that called `ctx.skip` with this reason. */
  skipped(reason: string): TrialSkipped;
}

/** Starts what one trial records. `trialContext` of `@trialkit/core/testing` uses it outside a run. */
export function startRecorder<I, E>(
  { evalCase, trial, bus, origin }: Pick<TrialInput<I, E>, 'evalCase' | 'trial' | 'bus' | 'origin'>,
  signal: AbortSignal,
): TrialRecorder {
  let ended = false;
  const attachments: Attachment[] = [];
  const spans: Span[] = [];
  const spanIds = new Set<string>();
  let spanBytes = 2;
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
    attachments.push(Object.freeze({ name, value: freezeRecorded(value) }));
    bus.emit({ type: 'AttachmentAdded', caseId: evalCase.id, trial, name, value });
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
      const offsetMs = Math.round(Math.max(0, origin.clock.now() - origin.started) * 1000) / 1000;
      const checked = createLog(message, data, logCount + 1, offsetMs, logBytes);
      logCount++;
      logBytes = checked.bytes;
      attach(LOG_ATTACHMENT, checked.entry);
    },
    span(value) {
      if (ended) return;
      const checked = validateSpan(value, spanIds, spanBytes);
      spans.push(checked.span);
      spanIds.add(checked.span.spanId);
      spanBytes = checked.bytes;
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
    get ended() {
      return ended;
    },
    attach,
    end() {
      ended = true;
    },
    fill(result) {
      if (usage.all.visible) result.usage = usage.all.snapshot();
      else if (usage.all.recorded) Object.defineProperty(result, ZERO_USAGE, { value: true });
      const by = usage.by();
      if (by !== undefined) result.usageBy = by;
      if (spans.length > 0) result.spans = Object.freeze([...spans]);
      if (Object.keys(metrics).length > 0) result.metrics = metrics;
      if (traceId !== undefined) result.traceId = traceId;
    },
    skipped(reason) {
      const by = usage.by();
      return {
        skip: reason,
        attachments,
        ...(usage.all.recorded && { usage: usage.all.snapshot() }),
        ...(by !== undefined && { usageBy: by }),
        ...(Object.keys(metrics).length > 0 && { metrics }),
        ...(traceId !== undefined && { traceId }),
        ...(spans.length > 0 && { spans: Object.freeze([...spans]) }),
      };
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
 * `TypeError` that marks a mistake in the use of trialkit (`misuse`) for a name or a value that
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
