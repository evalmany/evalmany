import { type Context, SpanStatusCode, trace } from '@opentelemetry/api';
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
import { afterEach, describe, expect, it } from 'vitest';
import { type OtelTracer, otelReporter } from '../src/index.js';

const T0 = Date.UTC(2026, 9, 31, 12);
const POLICY = { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 } as const;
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

function trialStarted(runId: string, ms: number, caseId: string, trial = 1): TrialkitEvent {
  return ev(runId, ms, { type: 'TrialStarted', caseId, trial });
}

function trialCompleted(
  runId: string,
  ms: number,
  fields: Record<string, unknown> & { caseId: string; outcome: string },
): TrialkitEvent {
  return ev(runId, ms, {
    type: 'TrialCompleted',
    trial: 1,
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

function setup(options: { genAi?: boolean | undefined } = {}) {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  const reporter = otelReporter({ tracer: provider.getTracer('test'), ...options });
  // Spans are exported when they end; forceFlush waits for the export to finish.
  const finished = async (): Promise<ReadableSpan[]> => {
    await provider.forceFlush();
    return exporter.getFinishedSpans();
  };
  return { reporter, finished };
}

/** A run with one case and two trials: a pass with usage and scores, then an error. */
function mixedRun(runId: string): TrialkitEvent[] {
  return [
    runStarted(runId, 0, 'qa', { model: 'gpt' }),
    caseStarted(runId, 10, 'c1'),
    trialStarted(runId, 20, 'c1', 1),
    trialCompleted(runId, 30, {
      caseId: 'c1',
      trial: 1,
      outcome: 'pass',
      scores: [{ name: 'exact', version: '1', value: 1, pass: true }],
      usage: { inputTokens: 5, outputTokens: 7 },
      traceId: 'abc',
    }),
    trialStarted(runId, 40, 'c1', 2),
    trialCompleted(runId, 50, {
      caseId: 'c1',
      trial: 2,
      outcome: 'error',
      error: { name: 'TimeoutError', message: 'too slow' },
    }),
    caseCompleted(runId, 60, 'c1', 'error'),
    runCompleted(runId, 70, false),
  ];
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
  it.each(['pass', 'fail', 'error', 'skip', 'xfail', 'xpass'])(
    'records the %s case outcome',
    async (outcome) => {
      const { reporter, finished } = setup();
      await emit(reporter, [
        runStarted('r1', 0, 'qa'),
        caseStarted('r1', 1, 'c1'),
        caseCompleted('r1', 2, 'c1', outcome),
        runCompleted('r1', 3, false),
      ]);
      expect(named(await finished(), 'trialkit.case c1').attributes['trialkit.outcome']).toBe(
        outcome,
      );
    },
  );

  it.each(['pass', 'fail', 'error', 'skip'])('records the %s check outcome', async (outcome) => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      ev('r1', 1, { type: 'CheckCompleted', name: 'check', outcome }),
      runCompleted('r1', 2, false),
    ]);
    expect(named(await finished(), 'trialkit.run qa').events[0]?.attributes).toMatchObject({
      'trialkit.check.name': 'check',
      'trialkit.check.outcome': outcome,
    });
  });

  it('records the config hash on the run span when supplied', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      { ...runStarted('r1', 0, 'qa'), configHash: 'sha256:abc' } as TrialkitEvent,
      runCompleted('r1', 1, true),
    ]);
    expect(named(await finished(), 'trialkit.run qa').attributes['trialkit.config_hash']).toBe(
      'sha256:abc',
    );
  });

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
      'trialkit.trial': 1,
      'trialkit.outcome': 'pass',
      'trialkit.score.exact.value': 1,
      'trialkit.score.exact.pass': true,
      'trialkit.tokens.input': 5,
      'trialkit.tokens.output': 7,
      'trialkit.task_trace_id': 'abc',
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

  it('does nothing for the events of a case or a trial that it does not know, and for a run that ended', async () => {
    const started: string[] = [];
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const real = provider.getTracer('test');
    const reporter = otelReporter({
      tracer: {
        startSpan: (name, options, parent) => {
          started.push(name);
          return real.startSpan(name, options, parent as Context | undefined);
        },
      },
    });
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      // A case that never started, and a trial that never started.
      trialCompleted('r1', 5, { caseId: 'ghost', outcome: 'pass' }),
      caseCompleted('r1', 6, 'ghost', 'pass'),
      caseStarted('r1', 10, 'c1'),
      trialCompleted('r1', 11, { caseId: 'c1', outcome: 'pass' }),
      caseCompleted('r1', 12, 'c1', 'pass'),
      runCompleted('r1', 20, true),
      // The run has ended: its events do nothing.
      caseStarted('r1', 30, 'late'),
      trialStarted('r1', 31, 'late'),
    ]);

    expect(started).toEqual(['trialkit.run qa', 'trialkit.case c1']);
    await provider.forceFlush();
    expect(exporter.getFinishedSpans().map((span) => span.name)).toEqual([
      'trialkit.case c1',
      'trialkit.run qa',
    ]);
  });

  it('records the reason of a check, and leaves out a value or a reason that the check does not have', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      ev('r1', 5, { type: 'CheckCompleted', name: 'a', outcome: 'fail', reason: 'too low' }),
      // A value of 0 is a value.
      ev('r1', 6, { type: 'CheckCompleted', name: 'b', outcome: 'pass', value: 0 }),
      runCompleted('r1', 10, false),
    ]);

    const [first, second] = named(await finished(), 'trialkit.run qa').events;
    expect(first?.attributes).toEqual({
      'trialkit.check.name': 'a',
      'trialkit.check.outcome': 'fail',
      'trialkit.check.reason': 'too low',
    });
    expect(second?.attributes).toEqual({
      'trialkit.check.name': 'b',
      'trialkit.check.outcome': 'pass',
      'trialkit.check.value': 0,
    });
  });

  it('adds no Datadog attribute to the trial span of a skipped case unless genAi is on', async () => {
    for (const genAi of [false, true]) {
      const { reporter, finished } = setup({ genAi });
      await emit(reporter, [
        runStarted('r1', 0, 'qa'),
        caseStarted('r1', 10, 'c1'),
        trialStarted('r1', 20, 'c1'),
        caseCompleted('r1', 30, 'c1', 'skip', 'login failed'),
        runCompleted('r1', 40, true),
      ]);
      const keys = Object.keys(named(await finished(), 'trialkit.trial c1 #1').attributes);
      expect(keys.includes('_dd.ml_obs.metadata')).toBe(genAi);
    }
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

  it('ends the trial span of a case that the task skipped (no TrialCompleted)', async () => {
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
      // Both runs use the case id c1 and trial 1: the reporter must keep them apart.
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

  it('nests each trial of a case under the case span, and ends each at its own event', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      caseStarted('r1', 10, 'c1'),
      trialStarted('r1', 20, 'c1', 1),
      trialCompleted('r1', 30, { caseId: 'c1', trial: 1, outcome: 'fail' }),
      trialStarted('r1', 40, 'c1', 2),
      trialCompleted('r1', 60, {
        caseId: 'c1',
        trial: 2,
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
    const trials = childrenOf(spans, kase);
    expect(trials.map((span) => span.attributes['trialkit.trial'])).toEqual([1, 2]);
    const [first, second] = trials;
    expect(msOf(first?.endTime ?? [0, 0])).toBe(T0 + 30);
    expect(msOf(second?.endTime ?? [0, 0])).toBe(T0 + 60);
    expect(second?.status).toEqual({ code: SpanStatusCode.ERROR, message: 'retry boom' });
    expect(kase.status).toEqual({ code: SpanStatusCode.ERROR, message: 'retry boom' });
  });

  // The case span says why the case ended in error: the first trial that ended in error says it.
  it('gives the case span the message of its first trial that ended in error', async () => {
    const { reporter, finished } = setup();
    const failing = (ms: number, trial: number, message: string) =>
      trialCompleted('r1', ms, {
        caseId: 'c1',
        trial,
        outcome: 'error',
        error: { name: 'Error', message },
      });
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      caseStarted('r1', 10, 'c1'),
      trialStarted('r1', 20, 'c1', 1),
      failing(30, 1, 'first'),
      trialStarted('r1', 40, 'c1', 2),
      failing(50, 2, 'second'),
      caseCompleted('r1', 60, 'c1', 'error', 'the reason of the case'),
      runCompleted('r1', 70, false),
    ]);

    const spans = await finished();
    expect(named(spans, 'trialkit.case c1').status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'first',
    });
    expect(named(spans, 'trialkit.trial c1 #2').status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'second',
    });
  });

  it('says why a case ended in error when no trial has a message, and leaves a case that passed alone', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      // A trial in error without an error value, then the case in error: the trial's own words.
      caseStarted('r1', 10, 'bare'),
      trialStarted('r1', 11, 'bare'),
      trialCompleted('r1', 12, { caseId: 'bare', outcome: 'error' }),
      caseCompleted('r1', 13, 'bare', 'error', 'the reason of the case'),
      // A case in error that ran no trial (a failed filter): the reason of the case.
      caseStarted('r1', 20, 'reasoned'),
      caseCompleted('r1', 21, 'reasoned', 'error', 'budget gone'),
      // Neither a trial message nor a reason.
      caseStarted('r1', 30, 'silent'),
      caseCompleted('r1', 31, 'silent', 'error'),
      // An error trial that a retry made good: the trial span has the error, the case has none.
      caseStarted('r1', 40, 'retried'),
      trialStarted('r1', 41, 'retried', 1),
      trialCompleted('r1', 42, {
        caseId: 'retried',
        trial: 1,
        outcome: 'error',
        error: { name: 'Error', message: 'transient' },
      }),
      trialStarted('r1', 43, 'retried', 2),
      trialCompleted('r1', 44, { caseId: 'retried', trial: 2, outcome: 'pass' }),
      caseCompleted('r1', 45, 'retried', 'pass'),
      runCompleted('r1', 50, false),
    ]);

    const spans = await finished();
    const status = (name: string) => named(spans, name).status;
    expect(status('trialkit.trial bare #1')).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'trial ended in error',
    });
    expect(status('trialkit.case bare')).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'trial ended in error',
    });
    expect(status('trialkit.case reasoned')).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'budget gone',
    });
    expect(status('trialkit.case silent')).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'case ended in error',
    });
    expect(status('trialkit.trial retried #1')).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'transient',
    });
    expect(status('trialkit.case retried').code).toBe(SpanStatusCode.UNSET);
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
        task: async (input: string) => input,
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

  describe('genAi', () => {
    function metadataOf(span: ReadableSpan): Record<string, unknown> {
      return JSON.parse(String(span.attributes['_dd.ml_obs.metadata']));
    }

    it('adds no gen_ai, error.type or _dd attribute by default and when false', async () => {
      for (const options of [{}, { genAi: false }, { genAi: undefined }]) {
        const { reporter, finished } = setup(options);
        await emit(reporter, mixedRun('r1'));
        const spans = await finished();
        expect(spans).toHaveLength(4);
        for (const span of spans) {
          const keys = Object.keys(span.attributes);
          expect(keys.filter((key) => /^(gen_ai\.|_dd\.|error\.)/.test(key))).toEqual([]);
        }
      }
    });

    it('keeps the default attributes byte-identical: genAi only adds keys', async () => {
      const plain = setup();
      const rich = setup({ genAi: true });
      await emit(plain.reporter, mixedRun('r1'));
      await emit(rich.reporter, mixedRun('r1'));
      const before = await plain.finished();
      const after = await rich.finished();
      expect(after.map((span) => span.name)).toEqual(before.map((span) => span.name));
      for (const [index, span] of before.entries()) {
        expect(after[index]?.attributes).toMatchObject(span.attributes);
        expect(after[index]?.status).toEqual(span.status);
      }
    });

    it('sets the operation name: unknown on run and case spans, invoke_agent on trial spans', async () => {
      const { reporter, finished } = setup({ genAi: true });
      await emit(reporter, mixedRun('r1'));
      const spans = await finished();
      expect(named(spans, 'trialkit.run qa').attributes['gen_ai.operation.name']).toBe('unknown');
      expect(named(spans, 'trialkit.case c1').attributes['gen_ai.operation.name']).toBe('unknown');
      for (const name of ['trialkit.trial c1 #1', 'trialkit.trial c1 #2']) {
        expect(named(spans, name).attributes['gen_ai.operation.name']).toBe('invoke_agent');
      }
    });

    it('copies the usage to gen_ai.usage.* and keeps trialkit.tokens.*', async () => {
      const { reporter, finished } = setup({ genAi: true });
      await emit(reporter, mixedRun('r1'));
      const spans = await finished();
      const first = named(spans, 'trialkit.trial c1 #1');
      expect(first.attributes).toMatchObject({
        'gen_ai.usage.input_tokens': 5,
        'gen_ai.usage.output_tokens': 7,
        'trialkit.tokens.input': 5,
        'trialkit.tokens.output': 7,
      });
      const second = named(spans, 'trialkit.trial c1 #2');
      expect(second.attributes).not.toHaveProperty('gen_ai.usage.input_tokens');
      expect(second.attributes).not.toHaveProperty('gen_ai.usage.output_tokens');
    });

    it('sets error.type from the error name on an errored trial only', async () => {
      const { reporter, finished } = setup({ genAi: true });
      await emit(reporter, mixedRun('r1'));
      const spans = await finished();
      expect(named(spans, 'trialkit.trial c1 #2').attributes['error.type']).toBe('TimeoutError');
      expect(named(spans, 'trialkit.trial c1 #1').attributes).not.toHaveProperty('error.type');
      expect(named(spans, 'trialkit.case c1').attributes).not.toHaveProperty('error.type');
    });

    it('writes _dd.ml_obs.metadata as a JSON object on run, case and trial spans', async () => {
      const { reporter, finished } = setup({ genAi: true });
      await emit(reporter, mixedRun('r1'));
      const spans = await finished();
      const identity = { eval: 'qa', run_id: 'r1', labels: { model: 'gpt' } };
      expect(metadataOf(named(spans, 'trialkit.run qa'))).toEqual({
        ...identity,
        ok: false,
      });
      expect(metadataOf(named(spans, 'trialkit.case c1'))).toEqual({
        ...identity,
        case_id: 'c1',
        outcome: 'error',
      });
      expect(metadataOf(named(spans, 'trialkit.trial c1 #1'))).toEqual({
        ...identity,
        case_id: 'c1',
        trial: 1,
        outcome: 'pass',
        scores: { exact: { value: 1, pass: true } },
        task_trace_id: 'abc',
      });
      expect(metadataOf(named(spans, 'trialkit.trial c1 #2'))).toEqual({
        ...identity,
        case_id: 'c1',
        trial: 2,
        outcome: 'error',
        scores: {},
      });
    });

    it('writes stopped_by to the run metadata, and metadata for a trial that the task skipped', async () => {
      const { reporter, finished } = setup({ genAi: true });
      await emit(reporter, [
        runStarted('r1', 0, 'qa'),
        caseStarted('r1', 10, 'c1'),
        trialStarted('r1', 20, 'c1'),
        caseCompleted('r1', 30, 'c1', 'skip', 'login failed'),
        ev('r1', 40, {
          type: 'RunCompleted',
          summary: { ...summary(false), stoppedBy: 'tokenBudget' },
        }),
      ]);
      const spans = await finished();
      expect(metadataOf(named(spans, 'trialkit.run qa'))).toMatchObject({
        ok: false,
        stopped_by: 'tokenBudget',
      });
      expect(metadataOf(named(spans, 'trialkit.trial c1 #1'))).toEqual({
        eval: 'qa',
        run_id: 'r1',
        labels: {},
        case_id: 'c1',
        trial: 1,
        outcome: 'skip',
      });
    });

    it('keeps score names that are odd object keys', async () => {
      const { reporter, finished } = setup({ genAi: true });
      await emit(reporter, [
        runStarted('r1', 0, 'qa'),
        caseStarted('r1', 10, 'c1'),
        trialStarted('r1', 20, 'c1'),
        trialCompleted('r1', 30, {
          caseId: 'c1',
          outcome: 'pass',
          scores: [
            { name: '__proto__', version: '1', value: 1, pass: true },
            { name: 'c++', version: '1', value: 0.5, pass: false },
          ],
        }),
        caseCompleted('r1', 40, 'c1', 'pass'),
        runCompleted('r1', 50, true),
      ]);
      const trial = named(await finished(), 'trialkit.trial c1 #1');
      // JSON.parse makes __proto__ an own key; match the text to test the keys themselves.
      expect(String(trial.attributes['_dd.ml_obs.metadata'])).toContain(
        '"scores":{"__proto__":{"value":1,"pass":true},"c++":{"value":0.5,"pass":false}}',
      );
    });

    it('adds the attributes in a real run from runEval', async () => {
      const { reporter, finished } = setup({ genAi: true });
      await runEval(
        defineEval({
          name: 'echo',
          dataset: { id: 'd', cases: [{ id: 'a', input: 'x' }] },
          task: async (input: string) => input,
          scorers: [{ name: 'exact', version: '1', score: () => ({ value: 1, pass: true }) }],
        }),
        { reporters: [reporter] },
      );
      const spans = await finished();
      expect(spans).toHaveLength(3);
      expect(spans.map((span) => span.attributes['gen_ai.operation.name']).sort()).toEqual([
        'invoke_agent',
        'unknown',
        'unknown',
      ]);
      expect(metadataOf(named(spans, 'trialkit.trial a #1'))).toMatchObject({
        eval: 'echo',
        case_id: 'a',
        outcome: 'pass',
        scores: { exact: { value: 1, pass: true } },
      });
    });

    it('rejects a genAi value that is not a boolean', () => {
      expect(() => otelReporter({ genAi: 'yes' as never })).toThrow(
        /^otelReporter: genAi must be a boolean, got "yes"$/,
      );
      expect(() => otelReporter({ genAi: 1 as never })).toThrow(TypeError);
    });
  });

  it('exports recorded spans under their actual parents, with offsets, status and attributes', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      caseStarted('r1', 10, 'c1'),
      trialStarted('r1', 20, 'c1'),
      trialCompleted('r1', 120, {
        caseId: 'c1',
        outcome: 'pass',
        spans: [
          {
            name: 'invoke_agent parent',
            spanId: 'root',
            start: 2,
            end: 80,
            status: 'ok',
            attributes: {
              text: 'hello',
              count: 2,
              enabled: false,
              strings: ['one', 'two'],
              numbers: [1, 2],
              booleans: [true, false],
              mixed: [true, 2],
              object: { id: 42 },
              nothing: null,
            },
          },
          {
            name: 'chat child',
            spanId: 'child',
            parentSpanId: 'root',
            start: 5,
            end: 25,
            status: 'error',
            attributes: { 'error.type': 'BadModel' },
          },
          {
            name: 'execute_tool grandchild',
            spanId: 'grandchild',
            parentSpanId: 'child',
            status: 'ok',
            attributes: {},
          },
          {
            name: 'execute_tool later',
            spanId: 'later',
            start: 150,
            status: 'ok',
            attributes: {},
          },
        ],
      }),
      caseCompleted('r1', 130, 'c1', 'pass'),
      runCompleted('r1', 140, true),
    ]);

    const spans = await finished();
    expect(spans.map((span) => span.name)).toEqual([
      'execute_tool later',
      'execute_tool grandchild',
      'chat child',
      'invoke_agent parent',
      'trialkit.trial c1 #1',
      'trialkit.case c1',
      'trialkit.run qa',
    ]);
    const trial = named(spans, 'trialkit.trial c1 #1');
    const parent = named(spans, 'invoke_agent parent');
    const child = named(spans, 'chat child');
    const grandchild = named(spans, 'execute_tool grandchild');
    const later = named(spans, 'execute_tool later');
    expect(childrenOf(spans, trial).map((span) => span.name)).toEqual([
      'execute_tool later',
      'invoke_agent parent',
    ]);
    expect(child.parentSpanContext?.spanId).toBe(parent.spanContext().spanId);
    expect(grandchild.parentSpanContext?.spanId).toBe(child.spanContext().spanId);
    expect([msOf(parent.startTime), msOf(parent.endTime)]).toEqual([T0 + 22, T0 + 100]);
    expect([msOf(child.startTime), msOf(child.endTime)]).toEqual([T0 + 25, T0 + 45]);
    expect([msOf(grandchild.startTime), msOf(grandchild.endTime)]).toEqual([T0 + 20, T0 + 120]);
    expect([msOf(later.startTime), msOf(later.endTime)]).toEqual([T0 + 170, T0 + 170]);
    expect(parent.status.code).toBe(SpanStatusCode.OK);
    expect(child.status.code).toBe(SpanStatusCode.ERROR);
    expect(trial.status.code).toBe(SpanStatusCode.UNSET);
    expect(parent.attributes).toEqual({
      text: 'hello',
      count: 2,
      enabled: false,
      strings: ['one', 'two'],
      numbers: [1, 2],
      booleans: [true, false],
      mixed: '[true,2]',
      object: '{"id":42}',
      nothing: 'null',
    });
  });

  it('preserves nanosecond offsets across a second boundary', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('precise', 0, 'qa'),
      caseStarted('precise', 10, 'c1'),
      trialStarted('precise', 20, 'c1'),
      trialCompleted('precise', 1100, {
        caseId: 'c1',
        outcome: 'pass',
        spans: [
          {
            name: 'precise tool',
            spanId: 'tool',
            start: 979.999999,
            end: 980.000001,
            status: 'ok',
            attributes: {},
          },
        ],
      }),
      caseCompleted('precise', 1110, 'c1', 'pass'),
      runCompleted('precise', 1120, true),
    ]);
    const span = named(await finished(), 'precise tool');
    expect(span.startTime).toEqual([T0 / 1000, 999_999_999]);
    expect(span.endTime).toEqual([T0 / 1000 + 1, 1]);
    expect(span.duration).toEqual([0, 2]);
  });

  it('attaches a span whose parent id is unknown to the trial span', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      caseStarted('r1', 10, 'c1'),
      trialStarted('r1', 20, 'c1'),
      trialCompleted('r1', 40, {
        caseId: 'c1',
        outcome: 'pass',
        spans: [
          {
            name: 'orphan',
            spanId: 'orphan',
            parentSpanId: 'missing',
            status: 'ok',
            attributes: {},
          },
        ],
      }),
      caseCompleted('r1', 50, 'c1', 'pass'),
      runCompleted('r1', 60, true),
    ]);
    const spans = await finished();
    const trial = named(spans, 'trialkit.trial c1 #1');
    const orphan = named(spans, 'orphan');
    expect(orphan.parentSpanContext?.spanId).toBe(trial.spanContext().spanId);
    expect([msOf(orphan.startTime), msOf(orphan.endTime)]).toEqual([T0 + 20, T0 + 40]);
  });

  it('clamps reversed offsets from an old file before calling the tracer', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('old', 0, 'qa'),
      caseStarted('old', 10, 'c1'),
      trialStarted('old', 20, 'c1'),
      trialCompleted('old', 40, {
        caseId: 'c1',
        outcome: 'pass',
        spans: [{ name: 'reversed', spanId: 's', start: 10, end: 5, attributes: {}, status: 'ok' }],
      }),
      caseCompleted('old', 50, 'c1', 'pass'),
      runCompleted('old', 60, true),
    ]);
    const span = named(await finished(), 'reversed');
    expect(msOf(span.startTime)).toBe(T0 + 30);
    expect(span.endTime).toEqual(span.startTime);
  });

  it('exports recorded spans without genAi mode, without changing runs that have none', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      caseStarted('r1', 10, 'c1'),
      trialStarted('r1', 20, 'c1'),
      trialCompleted('r1', 30, {
        caseId: 'c1',
        outcome: 'fail',
        spans: [{ name: 'chat', spanId: 'a', attributes: {}, status: 'ok' }],
      }),
      trialStarted('r1', 40, 'c1', 2),
      trialCompleted('r1', 50, { caseId: 'c1', trial: 2, outcome: 'pass' }),
      caseCompleted('r1', 60, 'c1', 'pass'),
      runCompleted('r1', 70, true),
    ]);
    const spans = await finished();
    expect(spans.map((span) => span.name)).toEqual([
      'chat',
      'trialkit.trial c1 #1',
      'trialkit.trial c1 #2',
      'trialkit.case c1',
      'trialkit.run qa',
    ]);
    expect(msOf(named(spans, 'chat').endTime)).toBe(T0 + 30);
    expect(named(spans, 'chat').attributes).toEqual({});
  });

  it('records valid trial logs as timed span events, including before skip', async () => {
    const { reporter, finished } = setup();
    await emit(reporter, [
      runStarted('r1', 0, 'qa'),
      caseStarted('r1', 10, 'c1'),
      trialStarted('r1', 20, 'c1'),
      ev('r1', 21, {
        type: 'AttachmentAdded',
        caseId: 'c1',
        trial: 1,
        name: 'trialkit.log.v1',
        value: { sequence: 1, offsetMs: 979.999999, message: 'hello', data: { n: 3 } },
      }),
      ev('r1', 22, {
        type: 'AttachmentAdded',
        caseId: 'c1',
        trial: 1,
        name: 'trialkit.log.v1',
        value: { sequence: 0, offsetMs: 0, message: 'bad' },
      }),
      caseCompleted('r1', 1100, 'c1', 'skip'),
      runCompleted('r1', 1101, true),
    ]);
    const trial = named(await finished(), 'trialkit.trial c1 #1');
    expect(trial.events).toHaveLength(1);
    expect(trial.events[0]?.name).toBe('trialkit.log');
    expect(trial.events[0]?.attributes).toEqual({
      'trialkit.log.sequence': 1,
      'trialkit.log.message': 'hello',
      'trialkit.log.data': '{"n":3}',
    });
    expect(trial.events[0]?.time).toEqual([Math.floor(T0 / 1000), 999999999]);
  });

  it('works with no tracer option, and rejects an object that is not a tracer', () => {
    expect(() => otelReporter()).not.toThrow();
    expect(() => otelReporter({ tracer: {} as never })).toThrow(TypeError);
  });
});

describe('the default tracer', () => {
  // The API keeps the global provider for the whole process: each test puts it back.
  afterEach(() => {
    trace.disable();
  });

  it('is the tracer of the global provider, with the scope of the package', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.setGlobalTracerProvider(provider);
    try {
      await runEval(
        {
          name: 'default-tracer',
          dataset: { cases: [{ id: 'a', input: 1 }] },
          task: (input: number) => input,
          scorers: [{ name: 'any', version: '1', score: () => ({ value: 1, pass: true }) }],
        },
        { reporters: [otelReporter()] },
      );
      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();

      expect(spans.map((span) => span.name).sort()).toEqual([
        'trialkit.case a',
        'trialkit.run default-tracer',
        'trialkit.trial a #1',
      ]);
      expect(new Set(spans.map((span) => span.instrumentationScope.name))).toEqual(
        new Set(['@trialkit/report-otel']),
      );
    } finally {
      await provider.shutdown();
    }
  });
});

describe('a tracer that throws', () => {
  interface Ended {
    name: string;
    status: { code: number; message?: string } | undefined;
  }

  /**
   * A tracer that has `startSpan` only. It throws when it starts the span `failOn`, and it lists
   * the spans in the order in which they end. A span named in `endThrows` throws when it ends, one
   * named in `contextThrows` throws from `spanContext()`, and one named in `statusThrows` throws
   * from `setStatus`. As in an SDK, `OK` is a final status.
   */
  function failingTracer(
    failOn: string,
    endThrows: readonly string[] = [],
    contextThrows: readonly string[] = [],
    statusThrows: readonly string[] = [],
  ) {
    const started: string[] = [];
    const ended: Ended[] = [];
    const tracer: OtelTracer = {
      startSpan(name) {
        if (name === failOn) throw new Error('tracer down');
        started.push(name);
        const spanId = String(started.length).padStart(16, '0');
        const kept: Ended = { name, status: undefined };
        return {
          spanContext: () => {
            if (contextThrows.includes(name)) throw new Error('context failed');
            return { traceId: '1'.repeat(32), spanId, traceFlags: 1 };
          },
          setAttribute: () => undefined,
          setStatus: (status) => {
            if (statusThrows.includes(name)) throw new Error(`status failed: ${name}`);
            if (kept.status?.code !== SpanStatusCode.OK) kept.status = status;
          },
          addEvent: () => undefined,
          end: () => {
            if (endThrows.includes(name)) throw new Error(`end failed: ${name}`);
            ended.push(kept);
          },
        };
      },
    };
    return { tracer, started, ended };
  }

  /** Gives the events to the reporter in order. The reporter is synchronous: an error throws here. */
  function send(reporter: Reporter, ...events: TrialkitEvent[]): void {
    for (const event of events) void reporter.onEvent(event);
  }

  it('ends the open spans of the run with ERROR, the children first, and throws the error', () => {
    const { tracer, ended } = failingTracer('trialkit.trial a #2');
    const reporter = otelReporter({ tracer });
    send(
      reporter,
      runStarted('r', 0, 'e'),
      caseStarted('r', 10, 'a'),
      trialStarted('r', 20, 'a', 1),
    );

    expect(() => reporter.onEvent(trialStarted('r', 30, 'a', 2))).toThrow('tracer down');

    expect(ended.map((span) => span.name)).toEqual([
      'trialkit.trial a #1',
      'trialkit.case a',
      'trialkit.run e',
    ]);
    for (const span of ended) {
      expect(span.status?.code).toBe(SpanStatusCode.ERROR);
      expect(span.status?.message).toContain('tracer down');
    }
  });

  it('forgets the run: its later events do nothing', () => {
    const { tracer, started } = failingTracer('trialkit.case a');
    const reporter = otelReporter({ tracer });
    send(reporter, runStarted('r', 0, 'e'));
    expect(() => reporter.onEvent(caseStarted('r', 10, 'a'))).toThrow('tracer down');
    const before = started.length;

    send(reporter, caseStarted('r', 20, 'b'), runCompleted('r', 30, true));

    expect(started).toHaveLength(before);
  });

  it('keeps the spans of another run that shares the reporter', () => {
    const { tracer, ended } = failingTracer('trialkit.case a');
    const reporter = otelReporter({ tracer });
    send(reporter, runStarted('bad', 0, 'bad'), runStarted('good', 5, 'good'));

    expect(() => reporter.onEvent(caseStarted('bad', 10, 'a'))).toThrow('tracer down');
    send(reporter, runCompleted('good', 20, true));

    expect(ended.map((span) => [span.name, span.status?.code])).toEqual([
      ['trialkit.run bad', SpanStatusCode.ERROR],
      ['trialkit.run good', undefined],
    ]);
  });

  it('ignores a second tracer error while it ends the spans, and ends the others', () => {
    const { tracer, ended } = failingTracer('trialkit.trial a #1', ['trialkit.case a']);
    const reporter = otelReporter({ tracer });
    send(reporter, runStarted('r', 0, 'e'), caseStarted('r', 10, 'a'));

    expect(() => reporter.onEvent(trialStarted('r', 20, 'a', 1))).toThrow('tracer down');

    expect(ended.map((span) => span.name)).toEqual(['trialkit.run e']);
  });

  it('ends every started span when setting the status fails too, and throws the first error', () => {
    const names = ['tool a', 'trialkit.trial a #1', 'trialkit.case a', 'trialkit.run e'];
    const { tracer, started, ended } = failingTracer('tool b', [], [], names);
    const reporter = otelReporter({ tracer });
    send(reporter, runStarted('r', 0, 'e'), caseStarted('r', 10, 'a'), trialStarted('r', 20, 'a'));
    const spans = [
      { name: 'tool a', spanId: 'a', status: 'ok', attributes: {} },
      { name: 'tool b', spanId: 'b', status: 'ok', attributes: {} },
    ];

    expect(() =>
      reporter.onEvent(trialCompleted('r', 30, { caseId: 'a', outcome: 'pass', spans })),
    ).toThrow('tracer down');

    // Every span ends, children first, although none of them takes a status.
    expect(ended.map((span) => span.name)).toEqual(names);
    // The run is forgotten: the next event of it starts no span.
    const count = started.length;
    send(reporter, caseStarted('r', 40, 'b'));
    expect(started).toHaveLength(count);
  });

  it('ends the recorded spans that started with ERROR, also one that recorded ok', () => {
    const { tracer, ended } = failingTracer('tool b');
    const reporter = otelReporter({ tracer });
    send(reporter, runStarted('r', 0, 'e'), caseStarted('r', 10, 'a'), trialStarted('r', 20, 'a'));
    const spans = [
      { name: 'tool a', spanId: 'a', status: 'ok', attributes: {} },
      { name: 'tool b', spanId: 'b', status: 'ok', attributes: {} },
    ];

    expect(() =>
      reporter.onEvent(trialCompleted('r', 30, { caseId: 'a', outcome: 'pass', spans })),
    ).toThrow('tracer down');

    expect(ended.map((span) => span.name)).toEqual([
      'tool a',
      'trialkit.trial a #1',
      'trialkit.case a',
      'trialkit.run e',
    ]);
    for (const span of ended) {
      expect(span.status?.code).toBe(SpanStatusCode.ERROR);
      expect(span.status?.message).toContain('tracer down');
    }
  });

  it('ends every recorded span on its own, and throws the first error, not one from ending', () => {
    const { tracer, ended } = failingTracer('tool c', ['tool b']);
    const reporter = otelReporter({ tracer });
    send(reporter, runStarted('r', 0, 'e'), caseStarted('r', 10, 'a'), trialStarted('r', 20, 'a'));
    const spans = ['a', 'b', 'c'].map((id) => ({
      name: `tool ${id}`,
      spanId: id,
      status: 'error',
      attributes: {},
    }));

    expect(() =>
      reporter.onEvent(trialCompleted('r', 30, { caseId: 'a', outcome: 'pass', spans })),
    ).toThrow('tracer down');

    // `tool b` cannot end: `tool a` still does, and so do the spans above them.
    expect(ended.map((span) => span.name)).toEqual([
      'tool a',
      'trialkit.trial a #1',
      'trialkit.case a',
      'trialkit.run e',
    ]);
  });

  it('ends every recorded span when ending one fails, and throws the first error', () => {
    const { tracer, ended } = failingTracer('', ['tool c', 'tool a']);
    const reporter = otelReporter({ tracer });
    send(reporter, runStarted('r', 0, 'e'), caseStarted('r', 10, 'a'), trialStarted('r', 20, 'a'));
    const spans = ['a', 'b', 'c'].map((id) => ({
      name: `tool ${id}`,
      spanId: id,
      status: 'ok',
      attributes: {},
    }));

    // The spans end children first: `tool c` fails first, and `tool a` fails after `tool b` ended.
    expect(() =>
      reporter.onEvent(trialCompleted('r', 30, { caseId: 'a', outcome: 'pass', spans })),
    ).toThrow('end failed: tool c');

    expect(ended.map((span) => span.name)).toEqual([
      'tool b',
      'trialkit.trial a #1',
      'trialkit.case a',
      'trialkit.run e',
    ]);
    expect(ended[0]?.status?.code).toBe(SpanStatusCode.ERROR);
  });

  it.each<[string, string, TrialkitEvent[], TrialkitEvent, string[]]>([
    ['run', 'trialkit.run e', [], runStarted('r', 0, 'e'), ['trialkit.run e']],
    [
      'case',
      'trialkit.case a',
      [runStarted('r', 0, 'e')],
      caseStarted('r', 10, 'a'),
      ['trialkit.case a', 'trialkit.run e'],
    ],
    [
      'trial',
      'trialkit.trial a #1',
      [runStarted('r', 0, 'e'), caseStarted('r', 10, 'a')],
      trialStarted('r', 20, 'a'),
      ['trialkit.trial a #1', 'trialkit.case a', 'trialkit.run e'],
    ],
  ])(
    'ends the %s span with ERROR, and registers nothing, when it fails after it started',
    (_kind, name, before, failing, names) => {
      const { tracer, started, ended } = failingTracer('', [], [name]);
      const reporter = otelReporter({ tracer });
      send(reporter, ...before);

      expect(() => reporter.onEvent(failing)).toThrow('context failed');

      expect(ended.map((span) => span.name)).toEqual(names);
      for (const span of ended) expect(span.status?.code).toBe(SpanStatusCode.ERROR);
      // The run is forgotten: the next event of it starts no span.
      const count = started.length;
      send(reporter, caseStarted('r', 30, 'b'));
      expect(started).toHaveLength(count);
    },
  );

  it('exports a recorded span that recorded ok with status ERROR after a tracer error', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const sdk = provider.getTracer('test');
    const tracer: OtelTracer = {
      startSpan(name, options, parent) {
        if (name === 'tool b') throw new Error('tracer down');
        return sdk.startSpan(name, options, parent as Context);
      },
    };
    const reporter = otelReporter({ tracer });
    send(reporter, runStarted('r', 0, 'e'), caseStarted('r', 10, 'a'), trialStarted('r', 20, 'a'));
    const spans = [
      { name: 'tool a', spanId: 'a', status: 'ok', attributes: {} },
      { name: 'tool b', spanId: 'b', status: 'ok', attributes: {} },
    ];

    expect(() =>
      reporter.onEvent(trialCompleted('r', 30, { caseId: 'a', outcome: 'pass', spans })),
    ).toThrow('tracer down');

    await provider.forceFlush();
    expect(exporter.getFinishedSpans().map((span) => [span.name, span.status.code])).toEqual([
      ['tool a', SpanStatusCode.ERROR],
      ['trialkit.trial a #1', SpanStatusCode.ERROR],
      ['trialkit.case a', SpanStatusCode.ERROR],
      ['trialkit.run e', SpanStatusCode.ERROR],
    ]);
  });

  it('is a reporter error of the run and no failed trial, and leaves no span open', async () => {
    const { tracer, started, ended } = failingTracer('trialkit.case a');
    const definition = defineEval({
      name: 'echo',
      dataset: {
        id: 'd',
        cases: [
          { id: 'a', input: 'x' },
          { id: 'b', input: 'y' },
        ],
      },
      task: async (input: string) => input,
      scorers: [{ name: 'exact', version: '1', score: () => ({ value: 1, pass: true }) }],
    });

    const result = await runEval(definition, { reporters: [otelReporter({ tracer })] });

    expect(result.reporterErrors.map((error) => error.message)).toEqual(['tracer down']);
    expect(result.cases.map((item) => item.outcome)).toEqual(['pass', 'pass']);
    expect(started).toEqual(['trialkit.run echo']);
    expect(ended.map((span) => span.name)).toEqual(['trialkit.run echo']);
  });
});
