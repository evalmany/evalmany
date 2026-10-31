import { describe, expect, it } from 'vitest';
import { type EvalDefinition, runEval, startRun } from '../src/index.js';
import { equals, memoryReporter, scriptedEval } from './helpers.js';

const single = (
  subject: EvalDefinition<string, string, string>['subject'],
  overrides: Partial<EvalDefinition<string, string, string>> = {},
): EvalDefinition<string, string, string> => ({
  name: 'single',
  dataset: { id: 'single', cases: [{ id: 'only', input: 'in', expected: 'right' }] },
  subject,
  scorers: [equals],
  ...overrides,
});

describe('runEval outcomes', () => {
  it('reports pass, fail and error, and the summary', async () => {
    const result = await runEval(
      scriptedEval({ good: ['pass'], bad: ['fail'], broken: ['error'] }),
    );
    expect(result.cases.map((c) => [c.caseId, c.outcome])).toEqual([
      ['good', 'pass'],
      ['bad', 'fail'],
      ['broken', 'error'],
    ]);
    expect(result.cases[1]?.reason).toBe(
      '0 of 1 trials passed, needs 1; equals: expected right, got wrong',
    );
    expect(result.cases[2]?.reason).toBe('Error: scripted error in broken trial 1');
    expect(result.summary).toMatchObject({ cases: { pass: 1, fail: 1, error: 1 }, ok: false });
  });

  it('maps marked cases to xfail and xpass', async () => {
    const definition = scriptedEval({ known: ['fail'], fixed: ['pass'] });
    const cases = definition.dataset.cases.map((c) => ({ ...c, xfail: 'bug 42' }));
    const result = await runEval({ ...definition, dataset: { id: 'x', cases } });
    expect(result.cases.map((c) => c.outcome)).toEqual(['xfail', 'xpass']);
    expect(result.cases[1]?.reason).toContain('remove the mark');
    expect(result.summary.ok).toBe(true);
  });

  it('skips marked and filtered cases without calling the subject', async () => {
    const definition = scriptedEval({ a: ['pass'], b: ['pass'], c: ['pass'] });
    const cases = definition.dataset.cases.map((c) =>
      c.id === 'a' ? { ...c, skip: 'setup missing' } : c,
    );
    const result = await runEval(
      { ...definition, dataset: { id: 'x', cases } },
      { filter: (c) => c.id !== 'b' },
    );
    expect(result.cases.map((c) => [c.outcome, c.reason])).toEqual([
      ['skip', 'setup missing'],
      ['skip', 'filtered out'],
      ['pass', undefined],
    ]);
    expect([...definition.calls.keys()]).toEqual(['c']);
  });

  it('skips the case when the subject calls ctx.skip', async () => {
    const result = await runEval(single(async (_, ctx) => ctx.skip('login failed')));
    expect(result.cases[0]).toMatchObject({ outcome: 'skip', reason: 'login failed' });
  });

  it('ends a slow trial in error, even if the subject ignores the signal', async () => {
    // The trial timeout is AbortSignal.timeout, which fake timers do not control: 20 ms of real time.
    const result = await runEval(
      single(() => new Promise<string>(() => {})),
      { trialTimeoutMs: 20 },
    );
    expect(result.cases[0]).toMatchObject({
      outcome: 'error',
      reason: 'TimeoutError: trial timed out after 20 ms',
    });
  });

  it('treats an invalid score as an error, not a fail', async () => {
    const result = await runEval(
      single(async () => 'right', {
        scorers: [{ name: 'broken', version: '1', score: () => ({ value: 2, pass: true }) }],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error' });
    expect(result.cases[0]?.reason).toContain('scorer "broken" returned value 2');
  });

  it('records attachments, usage and the trace id on the trial', async () => {
    const result = await runEval(
      single(async (_, ctx) => {
        ctx.attach('request', { prompt: 'p' });
        ctx.addUsage({ inputTokens: 10, outputTokens: 2 });
        ctx.addUsage({ inputTokens: 5 });
        ctx.traceId = 'trace-1';
        return 'right';
      }),
    );
    expect(result.cases[0]?.trials[0]).toMatchObject({
      attachments: [{ name: 'request', value: { prompt: 'p' } }],
      usage: { inputTokens: 15, outputTokens: 2 },
      traceId: 'trace-1',
    });
  });

  it('aborts: the running trial errors and later cases are skipped', async () => {
    const controller = new AbortController();
    const definition = scriptedEval(
      { first: ['pass'], second: ['pass'] },
      {
        subject: async (_, ctx) => {
          controller.abort();
          ctx.signal.throwIfAborted();
          return 'right';
        },
      },
    );
    const result = await runEval(definition, { signal: controller.signal });
    expect(result.cases.map((c) => [c.outcome, c.reason])).toEqual([
      ['error', 'AbortError: This operation was aborted'],
      ['skip', 'run aborted'],
    ]);
  });

  it('runs up to `concurrency` cases at a time', async () => {
    let running = 0;
    let peak = 0;
    const gate = Promise.withResolvers<void>();
    const definition = scriptedEval(
      Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((id) => [id, ['pass']])),
      {
        subject: async () => {
          peak = Math.max(peak, ++running);
          if (running === 2) gate.resolve();
          await gate.promise;
          running--;
          return 'right';
        },
      },
    );
    await runEval(definition, { concurrency: 2 });
    expect(peak).toBe(2);
  });

  it('rejects an eval without scorers or with duplicate case ids', async () => {
    await expect(runEval(single(async () => 'x', { scorers: [] }))).rejects.toThrow(
      'at least one scorer',
    );
    const duplicate = {
      id: 'd',
      cases: [
        { id: 'a', input: '' },
        { id: 'a', input: '' },
      ],
    };
    await expect(runEval(single(async () => 'x', { dataset: duplicate }))).rejects.toThrow(
      'two cases with id "a"',
    );
  });
});

describe('startRun', () => {
  it('runs each case once and finishes once', async () => {
    const definition = scriptedEval({ a: ['pass'] });
    const run = await startRun(definition);
    const [first] = definition.dataset.cases;
    if (!first) throw new Error('no case');
    await run.runCase(first);
    await expect(run.runCase(first)).rejects.toThrow('already ran');
    const [one, two] = await Promise.all([run.finish(), run.finish()]);
    expect(one).toBe(two);
    await expect(run.runCase(first)).rejects.toThrow('is finished');
  });
});

describe('events', () => {
  it('emits schema-valid events in order', async () => {
    const reporter = memoryReporter();
    await runEval(
      scriptedEval({ a: ['fail', 'pass'] }, { policy: { attempts: 2, verdict: { atLeast: 1 } } }),
      {
        reporters: [reporter],
        labels: { commit: 'abc' },
      },
    );
    expect(reporter.events.map((e) => e.type)).toEqual([
      'RunStarted',
      'CaseStarted',
      'TrialStarted',
      'TrialCompleted',
      'TrialStarted',
      'TrialCompleted',
      'CaseCompleted',
      'RunCompleted',
    ]);
    const runIds = new Set(reporter.events.map((e) => e.runId));
    expect(runIds.size).toBe(1);
  });

  it('keeps outcomes when a reporter throws, and reports the error', async () => {
    const result = await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [
        {
          onEvent(event) {
            if (event.type === 'CaseCompleted') throw new Error('disk full');
          },
        },
      ],
    });
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.reporterErrors).toEqual([{ name: 'Error', message: 'disk full' }]);
  });
});
