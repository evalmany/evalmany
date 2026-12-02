import { describe, expect, it } from 'vitest';
import { createSuite } from '../src/adapter.js';
import { defineEval, rate } from '../src/index.js';
import { isolatedTests } from './adapter-support.js';
import { equals, memoryReporter } from './helpers.js';

describe('definition suite concurrency', () => {
  it('overlaps within the bound, preserves per-case events and never runs unselected cases', async () => {
    const reporter = memoryReporter();
    const calls: string[] = [];
    let running = 0;
    let peak = 0;
    const definition = defineEval({
      name: 'overlap',
      dataset: {
        cases: ['a', 'filtered', 'b', 'c'].map((id) => ({ id, input: id, expected: 'right' })),
      },
      task: async (_input, ctx) => {
        calls.push(ctx.caseId);
        peak = Math.max(peak, ++running);
        await Promise.resolve();
        running--;
        return 'right';
      },
      scorers: [equals],
      checks: [rate({ name: 'all' }).atLeast(1)],
    });
    const suite = createSuite(definition, { concurrency: 2, reporters: [reporter] });
    suite.select(['a', 'b', 'c', 'set checks']);
    expect(calls).toEqual([]);
    for (const test of isolatedTests(suite).filter((candidate) => candidate.name !== 'filtered')) {
      await test.run();
    }
    await suite.close();
    expect(calls).toEqual(['a', 'b', 'c']);
    expect(peak).toBe(2);
    expect(
      reporter.events
        .filter((event) => event.type === 'CaseCompleted')
        .map((event) => event.caseId)
        .toSorted(),
    ).toEqual(['a', 'b', 'c']);
    for (const caseId of calls) {
      expect(
        reporter.events
          .filter((event) => 'caseId' in event && event.caseId === caseId)
          .map((event) => event.type),
      ).toEqual([
        'CaseStarted',
        'TrialStarted',
        'AttachmentAdded',
        'TrialCompleted',
        'CaseCompleted',
      ]);
    }
    const completed = reporter.events.at(-1);
    expect(completed?.type).toBe('RunCompleted');
  });

  it('aborts in-flight cases when a filter throws without unhandled rejections', async () => {
    const waiting = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const suite = createSuite(
      defineEval({
        name: 'abort overlap',
        dataset: { cases: ['a', 'b', 'c'].map((id) => ({ id, input: id, expected: 'right' })) },
        task: async (_input, ctx) => {
          signals.push(ctx.signal);
          waiting.resolve();
          return new Promise<string>(() => {});
        },
        scorers: [equals],
      }),
      {
        concurrency: 2,
        filter: (evalCase) => {
          if (evalCase.id === 'b') throw new Error('filter broke');
          return true;
        },
      },
    );
    const tests = isolatedTests(suite);
    const first = tests[0]?.run();
    await waiting.promise;
    await first;
    await expect(tests[1]?.run()).rejects.toThrow('filter broke');
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    await expect(suite.close()).rejects.toThrow('run stopped early by error');
  });
  it('keeps token overshoot within one trial per concurrent case', async () => {
    let calls = 0;
    const reporter = memoryReporter();
    const suite = createSuite(
      defineEval({
        name: 'concurrent budget',
        trials: 3,
        earlyStop: false,
        dataset: {
          cases: ['a', 'b', 'c', 'd'].map((id) => ({ id, input: id, expected: 'right' })),
        },
        task: async (_input, ctx) => {
          calls++;
          ctx.addUsage({ inputTokens: 1 });
          await Promise.resolve();
          return 'right';
        },
        scorers: [equals],
      }),
      { concurrency: 2, tokenBudget: 1, reporters: [reporter] },
    );
    for (const test of isolatedTests(suite)) await test.run();
    await expect(suite.close()).rejects.toThrow('run stopped early by tokenBudget');
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(2);
    const completed = reporter.events.at(-1);
    expect(completed?.type === 'RunCompleted' && completed.summary.usage.inputTokens).toBe(calls);
  });

  it('keeps early stop within each case when cases overlap', async () => {
    const trials: number[] = [];
    const suite = createSuite(
      defineEval({
        name: 'concurrent early stop',
        trials: 3,
        dataset: { cases: ['a', 'b', 'c'].map((id) => ({ id, input: id, expected: 'right' })) },
        task: async (_input, ctx) => {
          trials.push(ctx.trial);
          await Promise.resolve();
          return 'wrong';
        },
        scorers: [equals],
      }),
      { concurrency: 2 },
    );
    for (const test of isolatedTests(suite)) expect((await test.run()).status).toBe('fail');
    await suite.close();
    expect(trials).toEqual([1, 1, 1]);
  });

  it('aborts look-ahead when the current runner test aborts', async () => {
    const both = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const controller = new AbortController();
    const suite = createSuite(
      defineEval({
        name: 'runner abort',
        dataset: { cases: ['a', 'b', 'c'].map((id) => ({ id, input: id, expected: 'right' })) },
        task: (_input, ctx) => {
          signals.push(ctx.signal);
          if (signals.length === 2) both.resolve();
          return new Promise<string>(() => {});
        },
        scorers: [equals],
      }),
      { concurrency: 2 },
    );
    const tests = isolatedTests(suite);
    const first = tests[0]?.run(controller.signal);
    await both.promise;
    controller.abort();
    await first;
    for (const test of tests.slice(1)) await test.run();
    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    await expect(suite.close()).rejects.toThrow('run stopped early by signal');
  });
});
