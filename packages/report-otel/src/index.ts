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
import { describeValue } from '@trialkit/core/util';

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
  /**
   * Default: `false`. Adds the `gen_ai.*`, `error.type` and `_dd.ml_obs.metadata` attributes that
   * Datadog LLM Observability reads. The `trialkit.*` attributes stay.
   */
  genAi?: boolean | undefined;
}

interface CaseSpan {
  span: OtelSpan;
  /** The context of the case span. Trial spans are its children. */
  ctx: Context;
  /** The message of the first trial that ended in `error`. */
  error?: string;
  /** The trial spans that have not ended yet, by trial number. */
  trials: Map<number, OtelSpan>;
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
 * Writes one span per run, case and trial, with the times of the events. Each run keeps its own
 * spans, so runs that share the reporter never mix. The reporter never registers a provider.
 */
export function otelReporter(options: OtelReporterOptions = {}): Reporter {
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
    const span = tracer.startSpan(
      `trialkit.run ${event.evalName}`,
      {
        startTime: new Date(event.time),
        attributes: { ...runAttributes(event), ...operation('unknown') },
      },
      parent,
    );
    runs.set(event.runId, {
      span,
      ctx: trace.setSpanContext(parent, span.spanContext()),
      cases: new Map(),
      identity: { eval: event.evalName, run_id: event.runId, labels: event.labels },
    });
  }

  function startCase(run: RunSpan, event: CaseStarted): void {
    const span = tracer.startSpan(
      `trialkit.case ${event.caseId}`,
      {
        startTime: new Date(event.time),
        attributes: { 'trialkit.case_id': event.caseId, ...operation('unknown') },
      },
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
      `trialkit.trial ${event.caseId} #${event.trial}`,
      {
        startTime: new Date(event.time),
        attributes: {
          'trialkit.case_id': event.caseId,
          'trialkit.trial': event.trial,
          ...operation('invoke_agent'),
        },
      },
      evalCase.ctx,
    );
    evalCase.trials.set(event.trial, span);
  }

  function completeTrial(run: RunSpan, event: TrialCompleted): void {
    const evalCase = run.cases.get(event.caseId);
    const span = evalCase?.trials.get(event.trial);
    if (evalCase === undefined || span === undefined) return;
    evalCase.trials.delete(event.trial);
    recordTrialResult(span, event);
    if (genAi) recordTrialGenAi(span, event, run.identity);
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
    // A task that calls ctx.skip ends its trial without TrialCompleted: end that span here.
    for (const [trial, span] of evalCase.trials) {
      span.setAttribute('trialkit.outcome', event.outcome);
      if (genAi)
        setMetadata(span, {
          ...run.identity,
          case_id: event.caseId,
          trial,
          outcome: event.outcome,
        });
      endSpan(span, new Date(event.time));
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
    if (genAi)
      setMetadata(run.span, {
        ...run.identity,
        ok: event.summary.ok,
        ...(event.summary.stoppedBy !== undefined && { stopped_by: event.summary.stoppedBy }),
      });
    endRun(run, new Date(event.time));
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
      // `onEvent` starts a run before it gets here, and an attachment has no span.
      case 'RunStarted':
      case 'Attachment':
        break;
    }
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
      if (run) onRunEvent(run, event);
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

/** Writes the outcome, scores, tokens and task trace id of a finished trial. */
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
  if (event.traceId !== undefined) span.setAttribute('trialkit.task_trace_id', event.traceId);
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
  if (event.usage?.inputTokens !== undefined)
    span.setAttribute('gen_ai.usage.input_tokens', event.usage.inputTokens);
  if (event.usage?.outputTokens !== undefined)
    span.setAttribute('gen_ai.usage.output_tokens', event.usage.outputTokens);
  if (event.outcome === 'error' && event.error?.name !== undefined)
    span.setAttribute('error.type', event.error.name);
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
