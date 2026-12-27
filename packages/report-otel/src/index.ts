import type {
  AttachmentAdded,
  CaseCompleted,
  CaseStarted,
  CheckCompleted,
  EvalmanyEvent,
  Span as RecordedSpan,
  Reporter,
  RunCompleted,
  RunStarted,
  TrialCompleted,
  TrialStarted,
} from '@evalmany/core';
import {
  isLogEntry,
  LOG_ATTACHMENT,
  optionNames,
  parseTime,
  rejectUnknownKeys,
} from '@evalmany/core/internal';
import { describeValue, errorMessage } from '@evalmany/core/util';
import type { Context } from '@opentelemetry/api';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';

/** A span attribute value. */
type Attribute = string | number | boolean | string[] | number[] | boolean[];

/** The part of an OpenTelemetry span that the reporter uses. A span from `@opentelemetry/api` fits. */
export interface OtelSpan {
  spanContext(): { traceId: string; spanId: string; traceFlags: number };
  setAttribute(key: string, value: Attribute): void;
  setStatus(status: { code: number; message?: string }): void;
  addEvent(
    name: string,
    attributes?: Record<string, Attribute>,
    time?: Date | [number, number],
  ): void;
  end(endTime?: Date | [number, number]): void;
}

/** Options of `tracer.startSpan`. */
export interface OtelSpanOptions {
  startTime?: Date | [number, number];
  attributes?: Record<string, Attribute>;
}

/** The part of an OpenTelemetry `Tracer` that the reporter uses. A tracer from `@opentelemetry/api` fits. */
export interface OtelTracer {
  startSpan(name: string, options?: OtelSpanOptions, parent?: unknown): OtelSpan;
}

export interface OtelReporterOptions {
  /** Default: `trace.getTracer('@evalmany/report-otel')`, from the provider that the app registered. */
  tracer?: OtelTracer | undefined;
  /**
   * Default: `false`. Adds the `gen_ai.*`, `error.type` and `_dd.ml_obs.metadata` attributes that
   * Datadog LLM Observability reads. The `evalmany.*` attributes stay.
   */
  genAi?: boolean | undefined;
}

const OPTIONS = optionNames<OtelReporterOptions>({ tracer: true, genAi: true });

interface OpenSpan {
  span: OtelSpan;
  ctx: Context;
  /** Validated epoch milliseconds, also the origin of recorded trial offsets. */
  start: number;
}

interface CaseSpan extends OpenSpan {
  /** The message of the first trial that ended in `error`. */
  error?: string;
  /** The trial spans that have not ended yet, by trial number. */
  trials: Map<number, OpenSpan>;
}

interface RunSpan extends OpenSpan {
  cases: Map<string, CaseSpan>;
  /** What the `_dd.ml_obs.metadata` of every span of the run repeats. */
  identity: { eval: string; run_id: string; labels: Record<string, string> };
}

const SCOPE = '@evalmany/report-otel';
const OPERATION = 'gen_ai.operation.name';
const METADATA = '_dd.ml_obs.metadata';
const OTLP_MAX_SECONDS = 18_446_744_073;
const OTLP_MAX_NANOS = 709_551_615;
const OTLP_MAX_MILLIS = OTLP_MAX_SECONDS * 1000 + Math.floor(OTLP_MAX_NANOS / 1e6);

/**
 * Exports run, case and trial spans, task-recorded spans, and trial logs as span events.
 * Recorded attributes and log data can contain application data; redact them before recording.
 * Each run keeps its own spans, so runs that share the reporter never mix. The reporter never
 * registers a provider. An unknown option throws a `TypeError`.
 */
export function otelReporter(options: OtelReporterOptions = {}): Reporter {
  rejectUnknownKeys('otelReporter', options, OPTIONS);
  const tracer = options.tracer ?? trace.getTracer(SCOPE);
  if (typeof tracer.startSpan !== 'function')
    throw new TypeError('otelReporter: tracer must be an OpenTelemetry Tracer with startSpan');
  const genAi = options.genAi ?? false;
  if (typeof genAi !== 'boolean')
    throw new TypeError(`otelReporter: genAi must be a boolean, got ${describeValue(genAi)}`);
  const runs = new Map<string, RunSpan>();

  /** The `gen_ai.operation.name` attribute, only in `genAi` mode. */
  function operation(name: string): Record<string, Attribute> {
    return genAi ? { [OPERATION]: name } : {};
  }

  function startRun(event: RunStarted): void {
    const parent = context.active();
    const time = eventTime(event.time);
    const start = time.getTime();
    const evalName = event.evalName.toWellFormed();
    const span = tracer.startSpan(
      `evalmany.run ${evalName}`,
      {
        startTime: time,
        attributes: { ...runAttributes(event, evalName), ...operation('unknown') },
      },
      parent,
    );
    registered(span, time, () => {
      runs.set(event.runId, {
        span,
        start,
        ctx: trace.setSpanContext(parent, span.spanContext()),
        cases: new Map(),
        identity: { eval: event.evalName, run_id: event.runId, labels: event.labels },
      });
    });
  }

  function startCase(run: RunSpan, event: Pick<CaseStarted, 'caseId' | 'time'>): void {
    const time = eventTime(event.time);
    const start = time.getTime();
    const caseId = event.caseId.toWellFormed();
    const span = tracer.startSpan(
      `evalmany.case ${caseId}`,
      {
        startTime: time,
        attributes: { 'evalmany.case_id': caseId, ...operation('unknown') },
      },
      run.ctx,
    );
    registered(span, time, () => {
      run.cases.set(event.caseId, {
        span,
        start,
        ctx: trace.setSpanContext(run.ctx, span.spanContext()),
        trials: new Map(),
      });
    });
  }

  function startTrial(run: RunSpan, event: TrialStarted): void {
    const evalCase = run.cases.get(event.caseId);
    if (!evalCase) return;
    const time = eventTime(event.time);
    const start = time.getTime();
    const caseId = event.caseId.toWellFormed();
    const span = tracer.startSpan(
      `evalmany.trial ${caseId} #${event.trial}`,
      {
        startTime: time,
        attributes: {
          'evalmany.case_id': caseId,
          'evalmany.trial': event.trial,
          ...operation('invoke_agent'),
        },
      },
      evalCase.ctx,
    );
    registered(span, time, () => {
      evalCase.trials.set(event.trial, {
        span,
        ctx: trace.setSpanContext(evalCase.ctx, span.spanContext()),
        start,
      });
    });
  }

  function addLog(run: RunSpan, event: AttachmentAdded): void {
    if (event.name !== LOG_ATTACHMENT || !isLogEntry(event.value)) return;
    const trial = run.cases.get(event.caseId)?.trials.get(event.trial);
    if (!trial) return;
    const { sequence, offsetMs, message, data } = event.value;
    trial.span.addEvent(
      'evalmany.log',
      {
        'evalmany.log.sequence': sequence,
        'evalmany.log.message': message.toWellFormed(),
        ...(data !== undefined && { 'evalmany.log.data': JSON.stringify(data) }),
      },
      spanTime(trial.start, offsetMs, 'trial log offsetMs'),
    );
  }

  function completeTrial(run: RunSpan, event: TrialCompleted): void {
    const evalCase = run.cases.get(event.caseId);
    const trial = evalCase?.trials.get(event.trial);
    if (evalCase === undefined || trial === undefined) return;
    const time = eventTime(event.time);
    recordTrialResult(trial.span, event);
    if (genAi) recordTrialGenAi(trial.span, event, run.identity);
    let message: string | undefined;
    if (event.outcome === 'error') {
      message = event.error?.message ?? 'trial ended in error';
      if (evalCase.error === undefined) evalCase.error = message;
    }
    if (event.spans !== undefined) recordSpans(tracer, trial, event.spans, time.getTime());
    endSpan(trial, time, message);
    // The trial stays known until its span has ended: after a tracer error, `abandonRun` ends it.
    evalCase.trials.delete(event.trial);
  }

  function caseForCompletion(run: RunSpan, event: CaseCompleted): CaseSpan | undefined {
    const existing = run.cases.get(event.caseId);
    if (existing) return existing;
    if (event.outcome !== 'skip' || event.passes + event.failures + event.errors !== 0)
      return undefined;
    startCase(run, event);
    const skipped = run.cases.get(event.caseId);
    if (event.reason !== undefined)
      skipped?.span.setAttribute('evalmany.reason', event.reason.toWellFormed());
    return skipped;
  }

  function completeCase(run: RunSpan, event: CaseCompleted): void {
    const evalCase = caseForCompletion(run, event);
    if (!evalCase) return;
    const time = eventTime(event.time);
    // A task that calls ctx.skip ends its trial without TrialCompleted: end that span here.
    for (const [trial, recorded] of evalCase.trials) {
      recorded.span.setAttribute('evalmany.outcome', 'skip');
      if (genAi)
        setMetadata(recorded.span, {
          ...run.identity,
          case_id: event.caseId,
          trial,
          outcome: 'skip',
        });
      endSpan(recorded, time);
      evalCase.trials.delete(trial);
    }
    evalCase.span.setAttribute('evalmany.outcome', event.outcome);
    if (genAi)
      setMetadata(evalCase.span, {
        ...run.identity,
        case_id: event.caseId,
        outcome: event.outcome,
      });
    let message: string | undefined;
    if (event.outcome === 'error')
      message = evalCase.error ?? event.reason ?? 'case ended in error';
    endSpan(evalCase, time, message);
    // The case stays known until its span has ended: after a tracer error, `abandonRun` ends it.
    run.cases.delete(event.caseId);
  }

  function addCheck(run: RunSpan, event: CheckCompleted): void {
    run.span.addEvent(
      'evalmany.check',
      {
        'evalmany.check.name': event.name.toWellFormed(),
        'evalmany.check.outcome': event.outcome,
        ...(event.value !== undefined && { 'evalmany.check.value': event.value }),
        ...(event.reason !== undefined && { 'evalmany.check.reason': event.reason.toWellFormed() }),
      },
      eventTime(event.time),
    );
  }

  function completeRun(run: RunSpan, event: RunCompleted): void {
    const time = eventTime(event.time);
    runs.delete(event.runId);
    run.span.setAttribute('evalmany.ok', event.summary.ok);
    if (event.summary.stoppedBy !== undefined)
      run.span.setAttribute('evalmany.stopped_by', event.summary.stoppedBy);
    if (genAi)
      setMetadata(run.span, {
        ...run.identity,
        ok: event.summary.ok,
        ...(event.summary.stoppedBy !== undefined && { stopped_by: event.summary.stoppedBy }),
      });
    endRun(run, (opened) => endSpan(opened, time));
  }

  /**
   * Ends a run after a tracer error. Core gives a reporter that throws no more events, so no
   * `RunCompleted` comes: end the open spans here, children first, with status `ERROR`. Each span
   * ends on its own, and a second tracer error is ignored: the first one is the error that core
   * records.
   */
  function abandonRun(run: RunSpan, event: EvalmanyEvent, error: unknown): void {
    runs.delete(event.runId);
    const time = parseTime(event.time);
    const end = time !== undefined && inOtlpRange(time) ? time : 0;
    const status = { code: SpanStatusCode.ERROR, message: stopped(error) };
    endRun(run, ({ span, start }) => settle(span, new Date(Math.max(start, end)), status));
  }

  /** Opens or ends the spans that an event of a started run says. */
  function onRunEvent(run: RunSpan, event: EvalmanyEvent): void {
    switch (event.type) {
      case 'CaseStarted':
        startCase(run, event);
        break;
      case 'TrialStarted':
        startTrial(run, event);
        break;
      case 'TrialCompleted':
        completeTrial(run, event);
        break;
      case 'CaseCompleted':
        completeCase(run, event);
        break;
      case 'CheckCompleted':
        addCheck(run, event);
        break;
      case 'RunCompleted':
        completeRun(run, event);
        break;
      case 'AttachmentAdded':
        addLog(run, event);
        break;
      case 'RunStarted':
        break;
    }
  }

  // No close(): a reporter that throws gets no RunCompleted, so `onEvent` ends the open spans of a
  // run itself when it throws. A reporter that several runs share gets one close() per run, and
  // nothing says which run it is for.

  return {
    onEvent(event: EvalmanyEvent): void {
      if (event.type === 'RunStarted') {
        startRun(event);
        return;
      }
      const run = runs.get(event.runId);
      // Events of a run that is unknown or has ended do nothing.
      if (run === undefined) return;
      try {
        onRunEvent(run, event);
      } catch (error) {
        abandonRun(run, event, error);
        throw error;
      }
    },
  };
}

function attributeKey(key: string): string {
  if (!key.isWellFormed())
    throw new TypeError(
      `OpenTelemetry attribute key ${describeValue(key)} cannot be encoded losslessly as UTF-8; use Unicode scalar characters in attribute keys`,
    );
  return key;
}

function recordedKey(key: string): string {
  if (key === '')
    throw new TypeError('OpenTelemetry recorded attribute key "" is empty; use a nonempty key');
  if (key === '__proto__')
    throw new TypeError(
      'OpenTelemetry recorded attribute key "__proto__" is not supported by the JavaScript SDK; use a different key',
    );
  return attributeKey(key);
}

function runAttributes(event: RunStarted, evalName: string): Record<string, Attribute> {
  const attributes: Record<string, Attribute> = {
    'evalmany.eval': evalName,
    'evalmany.run_id': event.runId.toWellFormed(),
    'evalmany.dataset.hash': event.dataset.hash.toWellFormed(),
  };
  if (event.configHash !== undefined)
    attributes['evalmany.config_hash'] = event.configHash.toWellFormed();
  for (const [key, value] of Object.entries(event.labels)) {
    attributes[attributeKey(`evalmany.label.${key}`)] = value.toWellFormed();
  }
  return attributes;
}

/** Calls `end` for each open span of the run, children first, and forgets the cases. */
function endRun(run: RunSpan, end: (open: OpenSpan) => void): void {
  for (const evalCase of run.cases.values()) {
    for (const trial of evalCase.trials.values()) end(trial);
    end(evalCase);
  }
  run.cases.clear();
  end(run);
}

/**
 * Start in record order so every parent context exists, then end in reverse parent order. A
 * recorded status is set when its span ends, because `OK` is final in an SDK. After a tracer error
 * every span that started ends with status `ERROR`, each on its own, and the first error is thrown.
 */
function recordSpans(
  tracer: OtelTracer,
  trial: OpenSpan,
  spans: readonly RecordedSpan[],
  completed: number,
): void {
  const contexts = new Map<string, Context>();
  const started: { span: OtelSpan; end: [number, number]; status: SpanStatus }[] = [];
  let failure: { error: unknown } | undefined;
  try {
    for (const recorded of spans) {
      const start = recorded.start ?? 0;
      const startTime = spanTime(trial.start, start, 'recorded span start');
      const endOffset = recorded.end ?? completed - trial.start;
      const end =
        Number.isFinite(endOffset) && endOffset <= start
          ? startTime
          : spanTime(trial.start, endOffset, 'recorded span end');
      const span = tracer.startSpan(
        recorded.name.toWellFormed(),
        {
          startTime,
          attributes: recordedAttributes(recorded.attributes),
        },
        (recorded.parentSpanId && contexts.get(recorded.parentSpanId)) ?? trial.ctx,
      );
      started.push({
        span,
        end,
        status: { code: recorded.status === 'ok' ? SpanStatusCode.OK : SpanStatusCode.ERROR },
      });
      contexts.set(recorded.spanId, trace.setSpanContext(trial.ctx, span.spanContext()));
    }
  } catch (error) {
    failure = { error };
  }
  for (const { span, end, status } of started.reverse()) {
    const problem = settle(
      span,
      end,
      failure === undefined
        ? status
        : { code: SpanStatusCode.ERROR, message: stopped(failure.error) },
    );
    failure ??= problem;
  }
  if (failure !== undefined) throw failure.error;
}

function inOtlpRange(milliseconds: number): boolean {
  return milliseconds >= 0 && milliseconds <= OTLP_MAX_MILLIS;
}

function eventTime(text: string): Date {
  const milliseconds = parseTime(text);
  if (milliseconds === undefined)
    throw new RangeError(
      `OpenTelemetry event time ${describeValue(text)} is not an RFC 3339 time with Z or an offset, so it has no OTLP uint64 nanosecond timestamp; use a time such as 2026-11-01T10:00:00Z`,
    );
  if (!inOtlpRange(milliseconds))
    throw new RangeError(
      `OpenTelemetry event time ${describeValue(text)} is outside the OTLP uint64 nanosecond range; use a timestamp in range`,
    );
  return new Date(milliseconds);
}

/** Add offsets before combining with epoch seconds, so nanoseconds survive. */
function spanTime(origin: number, offset: number, field: string): [number, number] {
  if (Number.isFinite(offset) && offset >= 0) {
    const originSeconds = Math.floor(origin / 1000);
    const nanos = Math.round((origin - originSeconds * 1000 + (offset % 1000)) * 1e6);
    const seconds = originSeconds + Math.floor(offset / 1000) + Math.floor(nanos / 1e9);
    const remainder = nanos % 1e9;
    if (
      seconds >= 0 &&
      (seconds < OTLP_MAX_SECONDS || (seconds === OTLP_MAX_SECONDS && remainder <= OTLP_MAX_NANOS))
    )
      return [seconds, remainder];
  }
  throw new RangeError(
    `OpenTelemetry ${field} ${describeValue(offset)} ms produces a timestamp outside the OTLP uint64 nanosecond range; use a smaller offset`,
  );
}

function recordedAttributes(attributes: RecordedSpan['attributes']): Record<string, Attribute> {
  const recorded: Record<string, Attribute> = Object.create(null);
  for (const [rawKey, value] of Object.entries(attributes)) {
    const key = recordedKey(rawKey);
    if (typeof value === 'string') {
      recorded[key] = value.toWellFormed();
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      recorded[key] = value;
    } else if (
      Array.isArray(value) &&
      (value.length === 0 ||
        (typeof value[0] !== 'object' &&
          value[0] !== null &&
          value.every((item) => typeof item === typeof value[0])))
    ) {
      recorded[key] =
        typeof value[0] === 'string'
          ? wellFormedStrings(value as string[])
          : (value as number[] | boolean[]);
    } else {
      recorded[key] = JSON.stringify(value);
    }
  }
  return recorded;
}

function wellFormedStrings(values: string[]): string[] {
  return values.some((value) => !value.isWellFormed())
    ? values.map((value) => value.toWellFormed())
    : values;
}

/** Ends a span at `time`, or at its start when `time` is earlier. */
function endSpan({ span, start }: OpenSpan, time: Date, error?: string): void {
  if (error !== undefined)
    span.setStatus({ code: SpanStatusCode.ERROR, message: error.toWellFormed() });
  span.end(new Date(Math.max(time.getTime(), start)));
}

interface SpanStatus {
  code: number;
  message?: string;
}

/** The message of a span that ends because the tracer failed. */
function stopped(error: unknown): string {
  return `reporter stopped: ${errorMessage(error)}`.toWellFormed();
}

/**
 * Sets the status of the span and ends it. The two calls are independent: the span ends even when
 * the status call throws. Returns the first error, or `undefined`, and never throws.
 */
function settle(
  span: OtelSpan,
  time: Date | [number, number],
  status: SpanStatus,
): { error: unknown } | undefined {
  let failure: { error: unknown } | undefined;
  try {
    span.setStatus(status);
  } catch (error) {
    failure = { error };
  }
  try {
    span.end(time);
  } catch (error) {
    failure ??= { error };
  }
  return failure;
}

/**
 * Runs `register` for a span that started. When it throws (a span whose `spanContext()` fails, for
 * example), the span ends with status `ERROR` and the error goes on: no span is left open, and the
 * run, case or trial is not registered.
 */
function registered<T>(span: OtelSpan, time: Date, register: () => T): T {
  try {
    return register();
  } catch (error) {
    settle(span, time, { code: SpanStatusCode.ERROR, message: stopped(error) });
    throw error;
  }
}

/** Writes the outcome, scores, tokens and task trace id of a finished trial. */
function recordTrialResult(span: OtelSpan, event: TrialCompleted): void {
  for (const score of event.scores) attributeKey(score.name);
  span.setAttribute('evalmany.outcome', event.outcome);
  for (const score of event.scores) {
    span.setAttribute(`evalmany.score.${score.name}.value`, score.value);
    span.setAttribute(`evalmany.score.${score.name}.pass`, score.pass);
  }
  const input = event.usage?.inputTokens;
  const output = event.usage?.outputTokens;
  if (input !== undefined && input !== null) span.setAttribute('evalmany.tokens.input', input);
  if (output !== undefined && output !== null) span.setAttribute('evalmany.tokens.output', output);
  if (event.traceId !== undefined)
    span.setAttribute('evalmany.task_trace_id', event.traceId.toWellFormed());
}

/** Writes the JSON object that Datadog merges into the span's metadata. */
function setMetadata(span: OtelSpan, metadata: Record<string, unknown>): void {
  span.setAttribute(METADATA, JSON.stringify(metadata));
}

/** Writes the tokens, error type and metadata of a finished trial for Datadog. */
function recordTrialGenAi(
  span: OtelSpan,
  event: TrialCompleted,
  identity: RunSpan['identity'],
): void {
  const input = event.usage?.inputTokens;
  const output = event.usage?.outputTokens;
  if (input !== undefined && input !== null) span.setAttribute('gen_ai.usage.input_tokens', input);
  if (output !== undefined && output !== null)
    span.setAttribute('gen_ai.usage.output_tokens', output);
  if (event.outcome === 'error' && event.error?.name !== undefined)
    span.setAttribute('error.type', event.error.name.toWellFormed());
  setMetadata(span, {
    ...identity,
    case_id: event.caseId,
    trial: event.trial,
    outcome: event.outcome,
    scores: Object.fromEntries(
      event.scores.map((score) => [score.name, { value: score.value, pass: score.pass }]),
    ),
    ...(event.traceId !== undefined && { task_trace_id: event.traceId }),
  });
}
