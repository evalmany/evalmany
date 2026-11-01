import { SpanStatusCode } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  defineEval,
  type Reporter,
  type RunSummary,
  runEval,
  SCHEMA_VERSION,
  type TrialkitEvent,
} from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { otelReporter } from '../src/index.js';

const T0 = Date.UTC(2026, 9, 31, 12);
const POLICY = { attempts: 1, verdict: 'all', earlyStop: true, errorRetries: 0 } as const;
const DATASET = { id: 'd', hash: 'h1', size: 1 };
const LIBRARY = { name: 'trialkit', version: '0.0.0' };

function summary(ok: boolean): RunSummary {
  return {
    cases: { pass: 0, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 },
    checks: { pass: 0, fail: 0, error: 0, skip: 0 },
    ok,
    durationMs: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

/** Builds an event of a run, `ms` after T0. The fields are the event's own. */
function ev(runId: string, ms: number, fields: Record<string, unknown>): TrialkitEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    runId,
    time: new Date(T0 + ms).toISOString(),
    ...fields,
  } as TrialkitEvent;
}

function runStarted(runId: string, ms: number, evalName: string, labels = {}): TrialkitEvent {
  return ev(runId, ms, {
    type: 'RunStarted',
    evalName,
    dataset: DATASET,
    library: LIBRARY,
    policy: POLICY,
    labels,
  });
}

function caseStarted(runId: string, ms: number, caseId: string): TrialkitEvent {
  return ev(runId, ms, { type: 'CaseStarted', caseId, tags: [] });
}

function trialStarted(runId: string, ms: number, caseId: string, attempt = 1): TrialkitEvent {
  return ev(runId, ms, { type: 'TrialStarted', caseId, attempt });
}

function trialCompleted(
  runId: string,
  ms: number,
  fields: Record<string, unknown> & { caseId: string; outcome: string },
): TrialkitEvent {
  return ev(runId, ms, {
    type: 'TrialCompleted',
    attempt: 1,
    scores: [],
    durationMs: 0,
    ...fields,
  });
}

function caseCompleted(
  runId: string,
  ms: number,
  caseId: string,
  outcome: string,
  reason?: string,
): TrialkitEvent {
  return ev(runId, ms, {
    type: 'CaseCompleted',
    caseId,
    outcome,
    ...(reason !== undefined && { reason }),
    passes: outcome === 'pass' ? 1 : 0,
    failures: outcome === 'fail' ? 1 : 0,
    errors: outcome === 'error' ? 1 : 0,
  });
}

function runCompleted(runId: string, ms: number, ok: boolean): TrialkitEvent {
  return ev(runId, ms, { type: 'RunCompleted', summary: summary(ok) });
}

async function emit(reporter: Reporter, events: readonly TrialkitEvent[]): Promise<void> {
  for (const event of events) await reporter.onEvent(event);
}

function setup() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const reporter = otelReporter({ tracer: provider.getTracer('test') });
  // Spans are exported when they end; forceFlush waits for the export to finish.
  const finished = async (): Promise<ReadableSpan[]> => {
    await provider.forceFlush();
    return exporter.getFinishedSpans();
  };
  return { reporter, finished };
}

/** Converts an OpenTelemetry time (seconds, nanoseconds) to epoch milliseconds. */
function msOf(time: readonly [number, number]): number {
  return time[0] * 1000 + time[1] / 1e6;
}

function named(spans: readonly ReadableSpan[], name: string): ReadableSpan {
  const span = spans.find((candidate) => candidate.name === name);
  if (!span) throw new Error(`no span named ${name}`);
  return span;
}

function childrenOf(spans: readonly ReadableSpan[], parent: ReadableSpan): ReadableSpan[] {
  return spans.filter((span) => span.parentSpanContext?.spanId === parent.spanContext().spanId);
}

describe('otelReporter', () => {
  it('nests run, case and trial spans, with event times and attributes', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa', { model: 'gpt' }),
      caseStarted('r1', 10, 'c1'),
      trialStarted('r1', 20, 'c1'),
      trialCompleted('r1', 120, {
        caseId: 'c1',
        outcome: 'pass',
        scores: [{ name: 'exact', version: '1', value: 1, pass: true }],
        usage: { inputTokens: 5, outputTokens: 7 },
        traceId: 'abc',
      }),
      caseCompleted('r1', 130, 'c1', 'pass'),
      runCompleted('r1', 140, true),
    ]);

    const spans = await finished();
    expect(spans).toHaveLength(3);
    const run = named(spans, 'trialkit.run qa');
    const kase = named(spans, 'trialkit.case c1');
    const trial = named(spans, 'trialkit.trial c1 #1');

    expect(run.parentSpanContext).toBeUndefined();
    expect(kase.parentSpanContext?.spanId).toBe(run.spanContext().spanId);
    expect(trial.parentSpanContext?.spanId).toBe(kase.spanContext().spanId);
    expect(new Set(spans.map((span) => span.spanContext().traceId)).size).toBe(1);

    expect([msOf(run.startTime), msOf(run.endTime)]).toEqual([T0, T0 + 140]);
    expect([msOf(kase.startTime), msOf(kase.endTime)]).toEqual([T0 + 10, T0 + 130]);
    expect([msOf(trial.startTime), msOf(trial.endTime)]).toEqual([T0 + 20, T0 + 120]);

    expect(run.attributes).toMatchObject({
      'trialkit.eval': 'qa',
      'trialkit.run_id': 'r1',
      'trialkit.dataset.hash': 'h1',
      'trialkit.label.model': 'gpt',
      'trialkit.ok': true,
    });
    expect(kase.attributes).toMatchObject({
      'trialkit.case_id': 'c1',
      'trialkit.outcome': 'pass',
    });
    expect(trial.attributes).toMatchObject({
      'trialkit.case_id': 'c1',
      'trialkit.attempt': 1,
      'trialkit.outcome': 'pass',
      'trialkit.score.exact.value': 1,
      'trialkit.score.exact.pass': true,
      'trialkit.tokens.input': 5,
      'trialkit.tokens.output': 7,
      'trialkit.subject_trace_id': 'abc',
    });
    expect(run.status.code).toBe(SpanStatusCode.UNSET);
    expect(trial.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('marks an error trial and its case with ERROR and the error message', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      caseStarted('r1', 10, 'c1'),
      trialStarted('r1', 20, 'c1'),
      trialCompleted('r1', 30, {
        caseId: 'c1',
        outcome: 'error',
        error: { name: 'Error', message: 'boom' },
      }),
      caseCompleted('r1', 40, 'c1', 'error'),
      runCompleted('r1', 50, false),
    ]);

    const spans = await finished();
    const trial = named(spans, 'trialkit.trial c1 #1');
    const kase = named(spans, 'trialkit.case c1');
    const run = named(spans, 'trialkit.run qa');
    expect(trial.status).toEqual({ code: SpanStatusCode.ERROR, message: 'boom' });
    expect(kase.status).toEqual({ code: SpanStatusCode.ERROR, message: 'boom' });
    expect(trial.attributes['trialkit.outcome']).toBe('error');
    expect(run.status.code).toBe(SpanStatusCode.UNSET);
    expect(run.attributes['trialkit.ok']).toBe(false);
  });

  it('records check results as events on the run span', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      ev('r1', 50, {
        type: 'CheckCompleted',
        name: 'pass-rate',
        outcome: 'pass',
        value: 0.5,
      }),
      runCompleted('r1', 60, true),
    ]);

    const run = named(await finished(), 'trialkit.run qa');
    expect(run.events).toHaveLength(1);
    expect(run.events[0]?.name).toBe('trialkit.check');
    expect(run.events[0]?.attributes).toEqual({
      'trialkit.check.name': 'pass-rate',
      'trialkit.check.outcome': 'pass',
      'trialkit.check.value': 0.5,
    });
    expect(msOf(run.events[0]?.time ?? [0, 0])).toBe(T0 + 50);
  });

  it('ends the trial span of a case that the subject skipped (no TrialCompleted)', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      caseStarted('r1', 10, 'c1'),
      trialStarted('r1', 20, 'c1'),
      caseCompleted('r1', 30, 'c1', 'skip', 'login failed'),
      runCompleted('r1', 40, true),
    ]);

    const spans = await finished();
    expect(spans.map((span) => span.name)).toEqual([
      'trialkit.trial c1 #1',
      'trialkit.case c1',
      'trialkit.run qa',
    ]);
    const trial = named(spans, 'trialkit.trial c1 #1');
    expect(trial.attributes['trialkit.outcome']).toBe('skip');
    expect(msOf(trial.endTime)).toBe(T0 + 30);
  });

  it('keeps two concurrent runs apart', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('a', 0, 'alpha'),
      runStarted('b', 5, 'beta'),
      // Both runs use the case id c1 and attempt 1: the reporter must keep them apart.
      caseStarted('a', 10, 'c1'),
      caseStarted('b', 15, 'c1'),
      trialStarted('a', 20, 'c1'),
      trialStarted('b', 25, 'c1'),
      trialCompleted('a', 30, { caseId: 'c1', outcome: 'pass' }),
      caseCompleted('a', 35, 'c1', 'pass'),
      runCompleted('a', 40, true),
    ]);

    const first = await finished();
    expect(first.map((span) => span.name)).toEqual([
      'trialkit.trial c1 #1',
      'trialkit.case c1',
      'trialkit.run alpha',
    ]);

    await emit(reporter, [
      trialCompleted('b', 50, {
        caseId: 'c1',
        outcome: 'error',
        error: { name: 'Error', message: 'bad' },
      }),
      caseCompleted('b', 55, 'c1', 'error'),
      runCompleted('b', 60, false),
    ]);

    const spans = await finished();
    expect(spans).toHaveLength(6);
    const alpha = named(spans, 'trialkit.run alpha');
    const beta = named(spans, 'trialkit.run beta');
    expect(alpha.spanContext().traceId).not.toBe(beta.spanContext().traceId);
    expect(alpha.attributes['trialkit.run_id']).toBe('a');
    expect(beta.attributes['trialkit.run_id']).toBe('b');
    expect([msOf(beta.startTime), msOf(beta.endTime)]).toEqual([T0 + 5, T0 + 60]);

    const betaCase = childrenOf(spans, beta)[0];
    expect(betaCase?.name).toBe('trialkit.case c1');
    const betaTrial = childrenOf(spans, betaCase ?? beta)[0];
    expect(betaTrial?.name).toBe('trialkit.trial c1 #1');
    expect([msOf(betaTrial?.startTime ?? [0, 0]), msOf(betaTrial?.endTime ?? [0, 0])]).toEqual([
      T0 + 25,
      T0 + 50,
    ]);
    expect(betaTrial?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'bad' });
    expect(beta.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('nests each attempt of a case under the case span, and ends each at its own event', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      caseStarted('r1', 10, 'c1'),
      trialStarted('r1', 20, 'c1', 1),
      trialCompleted('r1', 30, { caseId: 'c1', attempt: 1, outcome: 'fail' }),
      trialStarted('r1', 40, 'c1', 2),
      trialCompleted('r1', 60, {
        caseId: 'c1',
        attempt: 2,
        outcome: 'error',
        error: { name: 'Error', message: 'retry boom' },
      }),
      caseCompleted('r1', 70, 'c1', 'error'),
      runCompleted('r1', 80, false),
    ]);

    const spans = await finished();
    expect(spans.map((span) => span.name)).toEqual([
      'trialkit.trial c1 #1',
      'trialkit.trial c1 #2',
      'trialkit.case c1',
      'trialkit.run qa',
    ]);
    const kase = named(spans, 'trialkit.case c1');
    const attempts = childrenOf(spans, kase);
    expect(attempts.map((span) => span.attributes['trialkit.attempt'])).toEqual([1, 2]);
    const [first, second] = attempts;
    expect(msOf(first?.endTime ?? [0, 0])).toBe(T0 + 30);
    expect(msOf(second?.endTime ?? [0, 0])).toBe(T0 + 60);
    expect(second?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'retry boom' });
    expect(kase.status).toEqual({ code: SpanStatusCode.ERROR, message: 'retry boom' });
  });

  it('sets trialkit.stopped_by on the run span only when the run stopped early', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'budget'),
      ev('r1', 10, {
        type: 'RunCompleted',
        summary: { ...summary(false), stoppedBy: 'tokenBudget' },
      }),
      runStarted('r2', 20, 'plain'),
      runCompleted('r2', 30, true),
    ]);

    const spans = await finished();
    expect(named(spans, 'trialkit.run budget').attributes['trialkit.stopped_by']).toBe(
      'tokenBudget',
    );
    expect(named(spans, 'trialkit.run plain').attributes).not.toHaveProperty('trialkit.stopped_by');
  });

  it('traces a real run from runEval: one run span, a case span per case and a trial span per trial', async () => {
    const { reporter, finished } = setup();
    await runEval(
      defineEval({
        name: 'echo',
        dataset: {
          id: 'd',
          cases: [
            { id: 'a', input: 'x' },
            { id: 'b', input: 'y' },
          ],
        },
        subject: async (input: string) => input,
        scorers: [{ name: 'exact', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
      { reporters: [reporter] },
    );

    const spans = await finished();
    expect(spans).toHaveLength(5);
    const run = named(spans, 'trialkit.run echo');
    expect(run.parentSpanContext).toBeUndefined();
    expect(run.attributes['trialkit.eval']).toBe('echo');
    const cases = spans.filter((span) => span.name.startsWith('trialkit.case '));
    expect(cases).toHaveLength(2);
    for (const kase of cases) {
      expect(kase.parentSpanContext?.spanId).toBe(run.spanContext().spanId);
      expect(childrenOf(spans, kase)).toHaveLength(1);
    }
  });

  it('works with no tracer option, and rejects an object that is not a tracer', () => {
    expect(() => otelReporter()).not.toThrow();
    expect(() => otelReporter({ tracer: {} as never })).toThrow(TypeError);
  });
});
