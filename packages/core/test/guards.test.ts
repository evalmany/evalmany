import { describe, expect, it } from 'vitest';
import { defineEval, infrastructureError, rate, runEval } from '../src/index.js';
import { equals, memoryReporter } from './helpers.js';

const cases = ['a', 'b', 'c'].map((id) => ({ id, input: id, expected: 'right' }));

describe('run guards', () => {
  it('counts error trials including retries, skips unstarted cases and partial checks', async () => {
    let calls = 0;
    const result = await runEval(
      defineEval({
        name: 'error guard',
        dataset: { cases },
        errorRetries: 5,
        task: async () => {
          calls++;
          throw infrastructureError('offline');
        },
        scorers: [equals],
        checks: [rate({ name: 'all' }).atLeast(1)],
      }),
      { maxErrors: 2 },
    );
    expect(calls).toBe(2);
    expect(result.summary.stoppedBy).toBe('maxErrors');
    expect(result.summary.ok).toBe(false);
    expect(result.cases.map((c) => [c.caseId, c.outcome, c.trials.length])).toEqual([
      ['a', 'skip', 2],
      ['b', 'skip', 0],
      ['c', 'skip', 0],
    ]);
    expect(result.cases[1]?.reason).toBe('error limit of 2 reached');
    expect(result.checks[0]?.outcome).toBe('skip');
  });

  it('does not state maxErrors when the last error did not prevent work', async () => {
    const result = await runEval(
      defineEval({
        name: 'last error',
        dataset: { cases: cases.slice(0, 1) },
        task: async () => {
          throw infrastructureError('offline');
        },
        scorers: [equals],
      }),
      { maxErrors: 1 },
    );
    expect(result.cases[0]?.outcome).toBe('error');
    expect(result.summary.stoppedBy).toBeUndefined();
  });

  it('aborts concurrent hung trials at the whole-run deadline and closes events', async () => {
    const reporter = memoryReporter();
    const signals: AbortSignal[] = [];
    // A real timer is the behavior under test; no wall-clock duration is asserted.
    const result = await runEval(
      defineEval({
        name: 'deadline',
        dataset: { cases },
        errorRetries: 5,
        task: (_input, ctx) => {
          signals.push(ctx.signal);
          return new Promise<string>(() => {});
        },
        scorers: [equals],
        checks: [rate({ name: 'all' }).atLeast(1)],
      }),
      { runTimeoutMs: 20, concurrency: 2, reporters: [reporter] },
    );
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(result.summary.stoppedBy).toBe('runTimeout');
    expect(result.summary.ok).toBe(false);
    expect(result.cases[2]?.reason).toBe('run timed out after 20 ms');
    expect(result.checks[0]?.outcome).toBe('skip');
    expect(reporter.events.at(-1)?.type).toBe('RunCompleted');
    expect(result.reporterErrors).toEqual([]);
  });
});

describe('stoppedBy and a case that runs beside an error', () => {
  const pair = ['a', 'b'].map((id) => ({ id, input: id, expected: id }));
  const limit = { maxErrors: 1, concurrency: 2 };

  // Where the work of `a` settles, compared with the error of `b`, depends on the order of the
  // steps of the event loop (spec/scenarios.md). Each language sweeps that order and checks that
  // the flag follows what the error limit did.
  it.each(Array.from({ length: 13 }, (_, turns) => turns))(
    'states maxErrors only when the error limit cut the other case: b fails after %i turns',
    async (turns) => {
      const result = await runEval(
        defineEval({
          name: 'beside an error',
          dataset: { cases: pair },
          task: async (input) => {
            if (input === 'a') return input;
            for (let turn = 0; turn < turns; turn++) await Promise.resolve();
            throw infrastructureError('HTTP 503');
          },
          scorers: [equals],
        }),
        limit,
      );
      const [a, b] = result.cases;
      expect(b?.outcome).toBe('error');
      expect([
        { a: 'pass', stoppedBy: undefined },
        { a: 'AbortError: error limit of 1 reached', stoppedBy: 'maxErrors' },
      ]).toContainEqual({ a: a?.reason ?? a?.outcome, stoppedBy: result.summary.stoppedBy });
    },
  );

  it('states maxErrors when the error limit cut a case that was still running', async () => {
    const result = await runEval(
      defineEval({
        name: 'cut by an error',
        dataset: { cases: pair },
        task: async (input) => {
          if (input === 'b') throw infrastructureError('HTTP 503');
          return new Promise<string>(() => {});
        },
        scorers: [equals],
      }),
      limit,
    );
    expect(result.cases.map(({ caseId, outcome, reason }) => [caseId, outcome, reason])).toEqual([
      ['a', 'error', 'AbortError: error limit of 1 reached'],
      ['b', 'error', 'InfrastructureError: HTTP 503'],
    ]);
    expect(result.summary.stoppedBy).toBe('maxErrors');
  });
});
