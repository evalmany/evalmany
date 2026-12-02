import type { Context } from '@opentelemetry/api';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import type {
  AttachmentAdded,
  CaseCompleted,
  CaseStarted,
  CheckCompleted,
  Span as RecordedSpan,
  Reporter,
  RunCompleted,
  RunStarted,
  TrialCompleted,
  TrialkitEvent,
  TrialStarted,
} from '@trialkit/core';
import {
  isLogEntry,
  LOG_ATTACHMENT,
  optionNames,
  rejectUnknownKeys,
} from '@trialkit/core/internal';
import { describeValue, errorMessage } from '@trialkit/core/util';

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
  /** Default: `trace.getTracer('@trialkit/report-otel')`, from the provider that the app registered. */
  tracer?: OtelTracer | undefined;
  /**
   * Default: `false`. Adds the `gen_ai.*`, `error.type` and `_dd.ml_obs.metadata` attributes that
   * Datadog LLM Observability reads. The `trialkit.*` attributes stay.
   */
  genAi?: boolean | undefined;
}

const OPTIONS = optionNames<OtelReporterOptions>({ tracer: true, genAi: true });

interface CaseSpan {
  span: OtelSpan;
  /** The context of the case span. Trial spans are its children. */
  ctx: Context;
  /** The message of the first trial that ended in `error`. */
  error?: string;
  /** The trial spans that have not ended yet, by trial number. */
  trials: Map<number, TrialSpan>;
}

interface TrialSpan {
  span: OtelSpan;
  ctx: Context;
  /** Epoch milliseconds of TrialStarted, the base of recorded span offsets. */
  start: number;
}

interface RunSpan {
  span: OtelSpan;
  /** The context of the run span. Case spans are its children. */
  ctx: Context;
  cases: Map<string, CaseSpan>;
  /** What the `_dd.ml_obs.metadata` of every span of the run repeats. */
  identity: { eval: string; run_id: string; labels: Record<string, string> };
}

const SCOPE = '@trialkit/report-otel';
const OPERATION = 'gen_ai.operation.name';
const METADATA = '_dd.ml_obs.metadata';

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
    const time = new Date(event.time);
    const evalName = event.evalName.toWellFormed();
    const span = tracer.startSpan(
      `trialkit.run ${evalName}`,
      {
        startTime: time,
        attributes: { ...runAttributes(event, evalName), ...operation('unknown') },
      },
      parent,
    );
    registered(span, time, () => {
      runs.set(event.runId, {
        span,
        ctx: trace.setSpanContext(parent, span.spanContext()),
        cases: new Map(),
        identity: { eval: event.evalName, run_id: event.runId, labels: event.labels },
      });
    });
  }

  function startCase(run: RunSpan, event: Pick<CaseStarted, 'caseId' | 'time'>): void {
    const time = new Date(event.time);
    const caseId = event.caseId.toWellFormed();
    const span = tracer.startSpan(
      `trialkit.case ${caseId}`,
      {
        startTime: time,
        attributes: { 'trialkit.case_id': caseId, ...operation('unknown') },
      },
      run.ctx,
    );
    registered(span, time, () => {
      run.cases.set(event.caseId, {
        span,
        ctx: trace.setSpanContext(run.ctx, span.spanContext()),
        trials: new Map(),
      });
    });
  }

  function startTrial(run: RunSpan, event: TrialStarted): void {
    const evalCase = run.cases.get(event.caseId);
    if (!evalCase) return;
    const time = new Date(event.time);
    const caseId = event.caseId.toWellFormed();
    const span = tracer.startSpan(
      `trialkit.trial ${caseId} #${event.trial}`,
      {
        startTime: time,
        attributes: {
          'trialkit.case_id': caseId,
          'trialkit.trial': event.trial,
          ...operation('invoke_agent'),
        },
      },
      evalCase.ctx,
    );
    registered(span, time, () => {
      evalCase.trials.set(event.trial, {
        span,
        ctx: trace.setSpanContext(evalCase.ctx, span.spanContext()),
        start: Date.parse(event.time),
      });
    });
  }

  function addLog(run: RunSpan, event: AttachmentAdded): void {
    if (event.name !== LOG_ATTACHMENT || !isLogEntry(event.value)) return;
    const trial = run.cases.get(event.caseId)?.trials.get(event.trial);
    if (!trial) return;
    const { sequence, offsetMs, message, data } = event.value;
    trial.span.addEvent(
      'trialkit.log',
      {
        'trialkit.log.sequence': sequence,
        'trialkit.log.message': message.toWellFormed(),
        ...(data !== undefined && { 'trialkit.log.data': JSON.stringify(data) }),
      },
      spanTime(trial.start, offsetMs),
    );
  }

  function completeTrial(run: RunSpan, event: TrialCompleted): void {
    const evalCase = run.cases.get(event.caseId);
    const trial = evalCase?.trials.get(event.trial);
    if (evalCase === undefined || trial === undefined) return;
    recordTrialResult(trial.span, event);
    if (genAi) recordTrialGenAi(trial.span, event, run.identity);
    let message: string | undefined;
    if (event.outcome === 'error') {
      message = event.error?.message ?? 'trial ended in error';
      if (evalCase.error === undefined) evalCase.error = message;
    }
    if (event.spans !== undefined) recordSpans(tracer, trial, event.spans, Date.parse(event.time));
    endSpan(trial.span, new Date(event.time), message);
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
      skipped?.span.setAttribute('trialkit.reason', event.reason.toWellFormed());
    return skipped;
  }

  function completeCase(run: RunSpan, event: CaseCompleted): void {
    const evalCase = caseForCompletion(run, event);
    if (!evalCase) return;
    // A task that calls ctx.skip ends its trial without TrialCompleted: end that span here.
    for (const [trial, recorded] of evalCase.trials) {
      recorded.span.setAttribute('trialkit.outcome', 'skip');
      if (genAi)
        setMetadata(recorded.span, {
          ...run.identity,
          case_id: event.caseId,
          trial,
          outcome: 'skip',
        });
      endSpan(recorded.span, new Date(event.time));
      evalCase.trials.delete(trial);
    }
    evalCase.span.setAttribute('trialkit.outcome', event.outcome);
    if (genAi)
      setMetadata(evalCase.span, {
        ...run.identity,
        case_id: event.caseId,
        outcome: event.outcome,
      });
    let message: string | undefined;
    if (event.outcome === 'error')
      message = evalCase.error ?? event.reason ?? 'case ended in error';
    endSpan(evalCase.span, new Date(event.time), message);
    // The case stays known until its span has ended: after a tracer error, `abandonRun` ends it.
    run.cases.delete(event.caseId);
  }

  function addCheck(run: RunSpan, event: CheckCompleted): void {
    run.span.addEvent(
      'trialkit.check',
      {
        'trialkit.check.name': event.name.toWellFormed(),
        'trialkit.check.outcome': event.outcome,
        ...(event.value !== undefined && { 'trialkit.check.value': event.value }),
        ...(event.reason !== undefined && { 'trialkit.check.reason': event.reason.toWellFormed() }),
      },
      new Date(event.time),
    );
  }

  function completeRun(run: RunSpan, event: RunCompleted): void {
    runs.delete(event.runId);
    run.span.setAttribute('trialkit.ok', event.summary.ok);
    if (event.summary.stoppedBy !== undefined)
      run.span.setAttribute('trialkit.stopped_by', event.summary.stoppedBy);
    if (genAi)
      setMetadata(run.span, {
        ...run.identity,
        ok: event.summary.ok,
        ...(event.summary.stoppedBy !== undefined && { stopped_by: event.summary.stoppedBy }),
      });
    const time = new Date(event.time);
    endRun(run, (span) => endSpan(span, time));
  }

  /**
   * Ends a run after a tracer error. Core gives a reporter that throws no more events, so no
   * `RunCompleted` comes: end the open spans here, children first, with status `ERROR`. Each span
   * ends on its own, and a second tracer error is ignored: the first one is the error that core
   * records.
   */
  function abandonRun(run: RunSpan, event: TrialkitEvent, error: unknown): void {
    runs.delete(event.runId);
    const time = new Date(event.time);
    const status = { code: SpanStatusCode.ERROR, message: stopped(error) };
    endRun(run, (span) => {
      settle(span, time, status);
    });
  }

  /** Opens or ends the spans that an event of a started run says. */
  function onRunEvent(run: RunSpan, event: TrialkitEvent): void {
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
    onEvent(event: TrialkitEvent): void {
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

function runAttributes(event: RunStarted, evalName: string): Record<string, Attribute> {
  const attributes: Record<string, Attribute> = {
    'trialkit.eval': evalName,
    'trialkit.run_id': event.runId.toWellFormed(),
    'trialkit.dataset.hash': event.dataset.hash.toWellFormed(),
  };
  if (event.configHash !== undefined)
    attributes['trialkit.config_hash'] = event.configHash.toWellFormed();
  for (const [key, value] of Object.entries(event.labels)) {
    attributes[attributeKey(`trialkit.label.${key}`)] = value.toWellFormed();
  }
  return attributes;
}

/** Calls `end` for each open span of the run, children first, and forgets the cases. */
function endRun(run: RunSpan, end: (span: OtelSpan) => void): void {
  for (const evalCase of run.cases.values()) {
    for (const trial of evalCase.trials.values()) end(trial.span);
    end(evalCase.span);
  }
  run.cases.clear();
  end(run.span);
}

/**
 * Start in record order so every parent context exists, then end in reverse parent order. A
 * recorded status is set when its span ends, because `OK` is final in an SDK. After a tracer error
 * every span that started ends with status `ERROR`, each on its own, and the first error is thrown.
 */
function recordSpans(
  tracer: OtelTracer,
  trial: TrialSpan,
  spans: readonly RecordedSpan[],
  completed: number,
): void {
  const contexts = new Map<string, Context>();
  const started: { span: OtelSpan; end: number; status: SpanStatus }[] = [];
  let failure: { error: unknown } | undefined;
  try {
    for (const recorded of spans) {
      const start = recorded.start ?? 0;
      const span = tracer.startSpan(
        recorded.name.toWellFormed(),
        {
          startTime: spanTime(trial.start, start),
          attributes: recordedAttributes(recorded.attributes),
        },
        (recorded.parentSpanId && contexts.get(recorded.parentSpanId)) ?? trial.ctx,
      );
      started.push({
        span,
        end: Math.max(start, recorded.end ?? completed - trial.start),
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
      spanTime(trial.start, end),
      failure === undefined
        ? status
        : { code: SpanStatusCode.ERROR, message: stopped(failure.error) },
    );
    failure ??= problem;
  }
  if (failure !== undefined) throw failure.error;
}

/** Add offsets before combining with epoch seconds, so nanoseconds survive. */
function spanTime(origin: number, offset: number): [number, number] {
  const originSeconds = Math.floor(origin / 1000);
  const seconds = originSeconds + Math.floor(offset / 1000);
  const nanos = Math.round((origin - originSeconds * 1000 + (offset % 1000)) * 1e6);
  return [seconds + Math.floor(nanos / 1e9), nanos % 1e9];
}

function recordedAttributes(attributes: RecordedSpan['attributes']): Record<string, Attribute> {
  const recorded: Record<string, Attribute> = Object.create(null);
  for (const [rawKey, value] of Object.entries(attributes)) {
    const key = attributeKey(rawKey);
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

function endSpan(span: OtelSpan, time: Date | undefined, error?: string): void {
  if (error !== undefined)
    span.setStatus({ code: SpanStatusCode.ERROR, message: error.toWellFormed() });
  if (time) span.end(time);
  else span.end();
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
  time: Date | [number, number] | undefined,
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
  span.setAttribute('trialkit.outcome', event.outcome);
  for (const score of event.scores) {
    span.setAttribute(`trialkit.score.${score.name}.value`, score.value);
    span.setAttribute(`trialkit.score.${score.name}.pass`, score.pass);
  }
  const input = event.usage?.inputTokens;
  const output = event.usage?.outputTokens;
  if (input !== undefined && input !== null) span.setAttribute('trialkit.tokens.input', input);
  if (output !== undefined && output !== null) span.setAttribute('trialkit.tokens.output', output);
  if (event.traceId !== undefined)
    span.setAttribute('trialkit.task_trace_id', event.traceId.toWellFormed());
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
