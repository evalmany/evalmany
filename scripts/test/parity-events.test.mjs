import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { comparableEvents, eventDifference } from '../parity/events.mjs';
import { recorded, scenarios, timeouts } from '../parity/scenarios.mjs';

function event(fields) {
  return {
    schemaVersion: 1,
    runId: 'run-a',
    time: '2026-11-16T12:00:00.000Z',
    ...fields,
  };
}

const started = event({
  type: 'RunStarted',
  evalName: 'parity',
  dataset: { id: 'd', hash: 'sha256:ab', size: 2 },
  library: { name: '@evalmany/core', version: '0.1.0' },
  policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
  labels: { model: 'alpha' },
  config: { model: 'gpt-5' },
  configHash: 'sha256:cd',
});

it('compares alpha versions across registries without ignoring a different version', () => {
  const ts = comparableEvents(
    [{ ...started, library: { ...started.library, version: '0.1.0-alpha.10' } }],
    [],
    '@evalmany/core',
  );
  const python = (version) =>
    comparableEvents(
      [{ ...started, library: { name: 'evalmany-core', version } }],
      [],
      'evalmany-core',
    );

  expect(eventDifference(ts, python('0.1.0a10'))).toBeUndefined();
  expect(eventDifference(ts, python('0.1.0a11'))).toContain(
    '$.library.version: "0.1.0-alpha.10" !== "0.1.0-alpha.11"',
  );
});

function trial(caseId, trialNumber, extra = {}) {
  return [
    event({ type: 'CaseStarted', caseId, tags: ['a'] }),
    event({ type: 'TrialStarted', caseId, trial: trialNumber }),
    event({
      type: 'AttachmentAdded',
      caseId,
      trial: trialNumber,
      name: 'note',
      value: { kept: true },
    }),
    event({
      type: 'AttachmentAdded',
      caseId,
      trial: trialNumber,
      name: 'evalmany.log.v1',
      value: { sequence: 1, offsetMs: 4.5, message: 'started', data: { n: 1 } },
    }),
    event({
      type: 'TrialCompleted',
      caseId,
      trial: trialNumber,
      outcome: 'pass',
      scores: [{ name: 'equals', version: '1', value: 1, pass: true, reason: 'ok' }],
      durationMs: 12.5,
      metrics: { latencyMs: 0.5 },
      traceId: 'trace-a',
      ...extra,
    }),
    event({
      type: 'CaseCompleted',
      caseId,
      outcome: 'pass',
      passes: 1,
      failures: 0,
      errors: 0,
    }),
  ];
}

function streamOf(caseOrder) {
  return [
    started,
    ...caseOrder.flatMap((caseId) => trial(caseId, 1)),
    event({ type: 'CheckCompleted', name: 'check1', outcome: 'pass', value: 1 }),
    event({
      type: 'RunCompleted',
      summary: {
        cases: { pass: 2, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 },
        checks: { pass: 1, fail: 0, error: 0, skip: 0 },
        ok: true,
        durationMs: 40,
        usage: { inputTokens: 1, outputTokens: 2 },
      },
    }),
  ];
}

/** The same events with `c2` emitted before `c1`. A serial run must keep that order. */
function stream() {
  return streamOf(['c2', 'c1']);
}

function pythonStream(events) {
  return events.map((item) => {
    const copy = structuredClone(item);
    copy.runId = 'run-b';
    copy.time = '2026-11-16T12:00:01.000Z';
    if (copy.type === 'RunStarted') copy.library.name = 'evalmany-core';
    if (copy.type === 'TrialCompleted') copy.durationMs = 99;
    if (copy.type === 'RunCompleted') copy.summary.durationMs = 80;
    if (copy.name === 'evalmany.log.v1') copy.value.offsetMs = 8;
    return copy;
  });
}

describe('whole event streams', () => {
  const caseIds = ['c1', 'c2'];

  it('match after the fields that are allowed to differ are replaced', () => {
    const left = comparableEvents(stream(), caseIds, '@evalmany/core');
    const right = comparableEvents(pythonStream(stream()), caseIds, 'evalmany-core');
    expect(eventDifference(left, right)).toBeUndefined();
    expect(left.map((item) => item.type)).toEqual([
      'RunStarted',
      'CaseStarted',
      'TrialStarted',
      'AttachmentAdded',
      'AttachmentAdded',
      'TrialCompleted',
      'CaseCompleted',
      'CaseStarted',
      'TrialStarted',
      'AttachmentAdded',
      'AttachmentAdded',
      'TrialCompleted',
      'CaseCompleted',
      'CheckCompleted',
      'RunCompleted',
    ]);
    const completed = left.find((item) => item.type === 'TrialCompleted');
    expect(completed.metrics).toEqual({ latencyMs: 0.5 });
    expect(completed.traceId).toBe('trace-a');
    expect(completed.scores[0].reason).toBe('ok');
    const logged = left.find((item) => item.name === 'evalmany.log.v1');
    expect(logged.value).toEqual({ sequence: 1, offsetMs: 0, message: 'started', data: { n: 1 } });
  });

  it('fails when serial streams differ only in case order, and passes at concurrency 2', () => {
    const datasetOrder = streamOf(['c1', 'c2']);
    const reversed = stream();
    const serial = eventDifference(
      comparableEvents(datasetOrder, caseIds, '@evalmany/core', 1),
      comparableEvents(pythonStream(reversed), caseIds, 'evalmany-core', 1),
    );
    expect(serial).toBe('1 CaseStarted $.caseId: "c1" !== "c2"');
    const concurrent = eventDifference(
      comparableEvents(datasetOrder, caseIds, '@evalmany/core', 2),
      comparableEvents(pythonStream(reversed), caseIds, 'evalmany-core', 2),
    );
    expect(concurrent).toBeUndefined();
  });

  it('keeps the order of events inside one case at either concurrency', () => {
    const swapped = streamOf(['c1', 'c2']);
    const note = swapped.findIndex((item) => item.caseId === 'c1' && item.name === 'note');
    const logged = swapped.findIndex(
      (item) => item.caseId === 'c1' && item.name === 'evalmany.log.v1',
    );
    [swapped[note], swapped[logged]] = [swapped[logged], swapped[note]];
    for (const concurrency of [1, 2]) {
      const difference = eventDifference(
        comparableEvents(streamOf(['c1', 'c2']), caseIds, '@evalmany/core', concurrency),
        comparableEvents(pythonStream(swapped), caseIds, 'evalmany-core', concurrency),
      );
      expect(difference).toContain('AttachmentAdded $.name');
    }
  });

  it('keeps the order of events that share a case and a trial', () => {
    const left = comparableEvents(stream(), caseIds, '@evalmany/core');
    const names = left
      .filter((item) => item.caseId === 'c1' && item.type === 'AttachmentAdded')
      .map((item) => item.name);
    expect(names).toEqual(['note', 'evalmany.log.v1']);
  });

  it('fails when one payload field differs', () => {
    const left = comparableEvents(stream(), caseIds, '@evalmany/core');
    const right = comparableEvents(pythonStream(stream()), caseIds, 'evalmany-core');
    const completed = right.find((item) => item.type === 'TrialCompleted' && item.caseId === 'c1');
    completed.metrics.latencyMs = 9;
    expect(eventDifference(left, right)).toBe('11 TrialCompleted $.metrics.latencyMs: 0.5 !== 9');
  });

  it('does not replace a payload that only looks like a normalized field', () => {
    const left = comparableEvents(stream(), caseIds, '@evalmany/core');
    const right = comparableEvents(pythonStream(stream()), caseIds, 'evalmany-core');
    const note = right.find((item) => item.name === 'note' && item.caseId === 'c1');
    note.value = { kept: true, offsetMs: 4, time: '2026-11-16T12:00:00.000Z' };
    expect(eventDifference(left, right)).toContain('AttachmentAdded $.value');
    const startedEvent = right.find((item) => item.type === 'RunStarted');
    startedEvent.library.name = 'other-core';
    const normalized = comparableEvents([startedEvent], caseIds, 'evalmany-core');
    expect(normalized[0].library.name).toBe('other-core');
  });

  it('drops an error stack and keeps the name and the message', () => {
    const failed = event({
      type: 'TrialCompleted',
      caseId: 'c1',
      trial: 1,
      outcome: 'error',
      scores: [],
      durationMs: 1,
      error: {
        name: 'TimeoutError',
        message: 'trial timed out after 250 ms',
        stack: 'at task (a.js:1)',
        cause: { name: 'Error', message: 'late', stack: 'at inner (b.js:2)' },
      },
    });
    const other = structuredClone(failed);
    other.error.stack = 'File "oracle.py", line 1';
    other.error.cause.stack = 'File "oracle.py", line 2';
    other.durationMs = 50;
    const [left] = comparableEvents([failed], ['c1'], '@evalmany/core');
    const [right] = comparableEvents([other], ['c1'], 'evalmany-core');
    expect(left.error.stack).toBeUndefined();
    expect(left.error.cause.stack).toBeUndefined();
    expect(eventDifference([left], [right])).toBeUndefined();
    right.error.message = 'other';
    expect(eventDifference([left], [right])).toContain('$.error.message');
  });
});

describe('the scenario generator', () => {
  it('records an attachment, a metric, a log, labels, config and concurrency above 1', () => {
    const samples = fc.sample(recorded, { numRuns: 20, seed: 97 });
    expect(samples.length).toBe(20);
    for (const sample of samples) {
      expect(sample.options.concurrency).toBeGreaterThan(1);
      expect(sample.options.labels).toEqual(expect.any(Object));
      expect(sample.options.config).toEqual(expect.any(Object));
      for (const item of sample.dataset.cases) {
        for (const step of item.script) {
          expect(step.attach.name).toEqual(expect.any(String));
          expect(step.metric).toEqual({ name: expect.any(String), value: expect.any(Number) });
          expect(step.log.message).toEqual(expect.any(String));
          expect(step.traceId).toEqual(expect.any(String));
        }
      }
    }
  });

  it('includes a trial deadline and a run deadline', () => {
    const trialRuns = fc.sample(timeouts('trial'), { numRuns: 5, seed: 101 });
    const runLimits = fc.sample(timeouts('run'), { numRuns: 5, seed: 103 });
    expect(trialRuns.every((sample) => sample.options.trialTimeoutMs === 250)).toBe(true);
    expect(runLimits.every((sample) => sample.options.runTimeoutMs === 250)).toBe(true);
    expect(runLimits.every((sample) => sample.dataset.cases.length === 2)).toBe(true);
    expect(trialRuns[0].dataset.cases[0].script[0]).toMatchObject({
      step: 'hang',
      metric: { name: 'latencyMs', value: 0.5 },
      log: { message: 'waiting' },
      traceId: 'trace-timeout',
    });
  });

  it('can put an attachment on a step of the broad generator', () => {
    const samples = fc.sample(scenarios, { numRuns: 40, seed: 31 });
    const steps = samples.flatMap((sample) => sample.dataset.cases.flatMap((item) => item.script));
    expect(steps.some((step) => typeof step === 'object' && step.attach)).toBe(true);
    expect(samples.some((sample) => sample.options.labels)).toBe(true);
    expect(samples.some((sample) => sample.options.config)).toBe(true);
  });
});
