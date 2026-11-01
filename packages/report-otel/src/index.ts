import type { Context } from '@opentelemetry/api';
import { context, SpanStatusCode, trace } from '@opentelemetry/api';
import type {
  CaseCompleted,
  CaseStarted,
  CheckCompleted,
  Reporter,
  RunCompleted,
  RunStarted,
  TrialCompleted,
  TrialkitEvent,
  TrialStarted,
} from '@trialkit/core';

/** A span attribute value. */
type Attribute = string | number | boolean;

/** The part of an OpenTelemetry span that the reporter uses. A span from `@opentelemetry/api` fits. */
export interface OtelSpan {
  spanContext(): { traceId: string; spanId: string; traceFlags: number };
  setAttribute(key: string, value: Attribute): void;
  setStatus(status: { code: number; message?: string }): void;
  addEvent(name: string, attributes?: Record<string, Attribute>, time?: Date): void;
  end(endTime?: Date): void;
}

/** Options of `tracer.startSpan`. */
export interface OtelSpanOptions {
  startTime?: Date;
  attributes?: Record<string, Attribute>;
}

/** The part of an OpenTelemetry `Tracer` that the reporter uses. A tracer from `@opentelemetry/api` fits. */
export interface OtelTracer {
  startSpan(name: string, options?: OtelSpanOptions, parent?: unknown): OtelSpan;
}

export interface OtelReporterOptions {
  /** Default: `trace.getTracer('@trialkit/report-otel')`, from the provider that the app registered. */
  tracer?: OtelTracer;
}

interface CaseSpan {
  span: OtelSpan;
  /** The context of the case span. Trial spans are its children. */
  ctx: Context;
  /** The message of the first trial that ended in `error`. */
  error?: string;
  /** The trial spans that have not ended yet, by attempt. */
  trials: Map<number, OtelSpan>;
}

interface RunSpan {
  span: OtelSpan;
  /** The context of the run span. Case spans are its children. */
  ctx: Context;
  cases: Map<string, CaseSpan>;
}

const SCOPE = '@trialkit/report-otel';

/**
 * Writes one span per run, case and trial, with the times of the events. Each run keeps its own
 * spans, so runs that share the reporter never mix. The reporter never registers a provider.
 */
export function otelReporter(options: OtelReporterOptions = {}): Reporter {
  const tracer = options.tracer ?? trace.getTracer(SCOPE);
  if (typeof tracer.startSpan !== 'function')
    throw new TypeError('otelReporter: tracer must be an OpenTelemetry Tracer with startSpan');
  const runs = new Map<string, RunSpan>();

  function startRun(event: RunStarted): void {
    const parent = context.active();
    const span = tracer.startSpan(
      `trialkit.run ${event.evalName}`,
      { startTime: new Date(event.time), attributes: runAttributes(event) },
      parent,
    );
    runs.set(event.runId, {
      span,
      ctx: trace.setSpanContext(parent, span.spanContext()),
      cases: new Map(),
    });
  }

  function startCase(run: RunSpan, event: CaseStarted): void {
    const span = tracer.startSpan(
      `trialkit.case ${event.caseId}`,
      { startTime: new Date(event.time), attributes: { 'trialkit.case_id': event.caseId } },
      run.ctx,
    );
    run.cases.set(event.caseId, {
      span,
      ctx: trace.setSpanContext(run.ctx, span.spanContext()),
      trials: new Map(),
    });
  }

  function startTrial(run: RunSpan, event: TrialStarted): void {
    const evalCase = run.cases.get(event.caseId);
    if (!evalCase) return;
    const span = tracer.startSpan(
      `trialkit.trial ${event.caseId} #${event.attempt}`,
      {
        startTime: new Date(event.time),
        attributes: { 'trialkit.case_id': event.caseId, 'trialkit.attempt': event.attempt },
      },
      evalCase.ctx,
    );
    evalCase.trials.set(event.attempt, span);
  }

  function completeTrial(run: RunSpan, event: TrialCompleted): void {
    const evalCase = run.cases.get(event.caseId);
    const span = evalCase?.trials.get(event.attempt);
    if (!evalCase || !span) return;
    evalCase.trials.delete(event.attempt);
    recordTrialResult(span, event);
    let message: string | undefined;
    if (event.outcome === 'error') {
      message = event.error?.message ?? 'trial ended in error';
      if (evalCase.error === undefined) evalCase.error = message;
    }
    endSpan(span, new Date(event.time), message);
  }

  function completeCase(run: RunSpan, event: CaseCompleted): void {
    const evalCase = run.cases.get(event.caseId);
    if (!evalCase) return;
    run.cases.delete(event.caseId);
    // A subject that calls ctx.skip ends its trial without TrialCompleted: end that span here.
    for (const span of evalCase.trials.values()) {
      span.setAttribute('trialkit.outcome', event.outcome);
      endSpan(span, new Date(event.time));
    }
    evalCase.span.setAttribute('trialkit.outcome', event.outcome);
    let message: string | undefined;
    if (event.outcome === 'error')
      message = evalCase.error ?? event.reason ?? 'case ended in error';
    endSpan(evalCase.span, new Date(event.time), message);
  }

  function addCheck(run: RunSpan, event: CheckCompleted): void {
    run.span.addEvent(
      'trialkit.check',
      {
        'trialkit.check.name': event.name,
        'trialkit.check.outcome': event.outcome,
        ...(event.value !== undefined && { 'trialkit.check.value': event.value }),
        ...(event.reason !== undefined && { 'trialkit.check.reason': event.reason }),
      },
      new Date(event.time),
    );
  }

  function completeRun(run: RunSpan, event: RunCompleted): void {
    runs.delete(event.runId);
    run.span.setAttribute('trialkit.ok', event.summary.ok);
    if (event.summary.stoppedBy !== undefined)
      run.span.setAttribute('trialkit.stopped_by', event.summary.stoppedBy);
    endRun(run, new Date(event.time));
  }

  // No close(): core emits RunCompleted before it closes a reporter, so every run's spans have
  // ended by then, and a reporter that several runs share gets one close() per run.

  return {
    onEvent(event: TrialkitEvent): void {
      if (event.type === 'RunStarted') {
        startRun(event);
        return;
      }
      const run = runs.get(event.runId);
      // Events of a run that is unknown or has ended do nothing.
      if (!run) return;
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
      }
    },
  };
}

function runAttributes(event: RunStarted): Record<string, Attribute> {
  const attributes: Record<string, Attribute> = {
    'trialkit.eval': event.evalName,
    'trialkit.run_id': event.runId,
    'trialkit.dataset.hash': event.dataset.hash,
  };
  for (const [key, value] of Object.entries(event.labels)) {
    attributes[`trialkit.label.${key}`] = value;
  }
  return attributes;
}

/** Ends the run's open spans, children first. */
function endRun(run: RunSpan, time: Date | undefined): void {
  for (const evalCase of run.cases.values()) {
    for (const span of evalCase.trials.values()) endSpan(span, time);
    endSpan(evalCase.span, time);
  }
  run.cases.clear();
  endSpan(run.span, time);
}

function endSpan(span: OtelSpan, time: Date | undefined, error?: string): void {
  if (error !== undefined) span.setStatus({ code: SpanStatusCode.ERROR, message: error });
  if (time) span.end(time);
  else span.end();
}

/** Writes the outcome, scores, tokens and subject trace id of a finished trial. */
function recordTrialResult(span: OtelSpan, event: TrialCompleted): void {
  span.setAttribute('trialkit.outcome', event.outcome);
  for (const score of event.scores) {
    span.setAttribute(`trialkit.score.${score.name}.value`, score.value);
    span.setAttribute(`trialkit.score.${score.name}.pass`, score.pass);
  }
  if (event.usage?.inputTokens !== undefined)
    span.setAttribute('trialkit.tokens.input', event.usage.inputTokens);
  if (event.usage?.outputTokens !== undefined)
    span.setAttribute('trialkit.tokens.output', event.usage.outputTokens);
  if (event.traceId !== undefined) span.setAttribute('trialkit.subject_trace_id', event.traceId);
}
