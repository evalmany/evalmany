import { describe, expect, it, vi } from 'vitest';
import { createSuite } from '../src/adapter.js';
import { defineEval, rate } from '../src/index.js';
import { startDefinitionRun } from '../src/run.js';
import { buildSuite } from '../src/suite.js';
import { validate, validateRunOptions } from '../src/validate.js';
import { isolatedTests } from './adapter-support.js';
import { equals, memoryReporter, readSpec } from './helpers.js';

const { outOfWindow, requestedCases } = readSpec<{
  outOfWindow: {
    caseIds: [string, string, string];
    concurrency: number;
    cutoffs: { cause: 'signal' | 'tokenBudget' | 'runTimeout' | 'none'; reason: string }[];
  };
  requestedCases: { concurrency: number; requestOrder: string[]; beforeRelease: string[] }[];
}>('fixtures/suite-close.json');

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

  it.each(requestedCases)(
    'does not drop a requested failure at capacity: $requestOrder/$concurrency',
    async ({ concurrency, requestOrder, beforeRelease }) => {
      const full = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const reporter = memoryReporter();
      const entered: string[] = [];
      let running = 0;
      let peak = 0;
      const suite = createSuite(
        {
          name: 'requested failure',
          dataset: { cases: outOfWindow.caseIds.map((id) => ({ id, input: id, expected: id })) },
          async task(id) {
            entered.push(id);
            peak = Math.max(peak, ++running);
            if (entered.length === concurrency) full.resolve();
            await release.promise;
            running--;
            return id === 'c' ? 'wrong' : id;
          },
          scorers: [equals],
        },
        { concurrency, reporters: [reporter] },
      );
      const byName = new Map(isolatedTests(suite).map((test) => [test.name, test]));
      const reports = Promise.all(requestOrder.map((name) => byName.get(name)?.run()));
      try {
        await full.promise;
        expect(entered).toEqual(beforeRelease);
        release.resolve();
        expect((await reports).map((report) => report?.status)).toEqual(
          requestOrder.map((name) => (name === 'c' ? 'fail' : 'pass')),
        );
        expect(entered.toSorted()).toEqual(outOfWindow.caseIds);
        expect(peak).toBe(concurrency);
      } finally {
        release.resolve();
        await suite.close();
      }
      expect(reporter.events.find((event) => event.type === 'RunCompleted')?.summary).toMatchObject(
        {
          cases: { pass: 2, fail: 1, skip: 0 },
          ok: false,
        },
      );
    },
  );

  it.each(['first', 'full', 'close'])('bounds an out-of-window request: %s', async (mode) => {
    const { caseIds, concurrency } = outOfWindow;
    const reporter = memoryReporter();
    const [a, b, c] = caseIds;
    const entered: string[] = [];
    const full = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    let running = 0;
    let peak = 0;
    const suite = createSuite(
      {
        name: 'out-of-window concurrency',
        dataset: { cases: caseIds.map((id) => ({ id, input: id, expected: id })) },
        async task(input) {
          entered.push(input);
          peak = Math.max(peak, ++running);
          if (running === concurrency) full.resolve();
          await (input === b && mode === 'full' ? releaseSecond : release).promise;
          running--;
          return input;
        },
        scorers: [equals],
      },
      { concurrency, reporters: [reporter] },
    );
    const tests = isolatedTests(suite);
    const first = mode === 'first' ? undefined : tests[0]?.run();
    try {
      if (first !== undefined) await full.promise;
      const last = tests[2]?.run();
      await full.promise;
      const beforeRelease = [...entered];
      if (mode === 'close') {
        await Promise.all([
          expect(suite.close()).rejects.toThrow(`${b}: 0/0 trials passed`),
          expect(first).resolves.toMatchObject({ status: 'fail' }),
          expect(last).resolves.toMatchObject({ status: 'skip' }),
        ]);
        expect(entered).toEqual([a, b]);
        const summary = reporter.events.find((event) => event.type === 'RunCompleted')?.summary;
        expect(summary?.stoppedBy).toBeUndefined();
        expect(summary?.cases.skip).toBe(0);
      } else {
        release.resolve();
        expect(await last).toMatchObject({ status: 'pass' });
        releaseSecond.resolve();
        for (const test of tests) expect(await test.run()).toMatchObject({ status: 'pass' });
        expect(entered.toSorted()).toEqual(caseIds);
      }
      expect(beforeRelease).toEqual(mode === 'first' ? [a, c] : [a, b]);
      expect(peak).toBe(concurrency);
    } finally {
      release.resolve();
      releaseSecond.resolve();
      if (mode !== 'close') await suite.close();
    }
  });

  it.each(
    outOfWindow.cutoffs.flatMap((cutoff) =>
      (cutoff.cause === 'none' ? [true] : [false, true]).map((closeFirst) => ({
        ...cutoff,
        closeFirst,
      })),
    ),
  )('keeps queued $cause before filters (close first: $closeFirst)', async (cutoff) => {
    const { cause, reason, closeFirst } = cutoff;
    const { caseIds, concurrency } = outOfWindow;
    const [a, b] = caseIds;
    const cases = [...caseIds, 'd'];
    const windowMs = 60_000;
    const reporter = memoryReporter();
    const stop = new AbortController();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const full = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const filtered: string[] = [];
    const finished: string[] = [];
    const definition = defineEval({
      name: 'queued cutoff',
      dataset: { cases: cases.map((id) => ({ id, input: id, expected: id })) },
      task: (input, ctx) => {
        ctx.addUsage({ inputTokens: 1 });
        return input;
      },
      scorers: [equals],
    });
    const checked = validate(
      definition,
      validateRunOptions({
        reporters: [reporter],
        ...(cause === 'tokenBudget' && { tokenBudget: 2 }),
        runTimeoutMs: windowMs,
        filter: ({ id }) => {
          filtered.push(id);
          if (id !== a && id !== b) throw new Error('the queued filter ran after cancellation');
          return true;
        },
      }),
    );
    const suite = buildSuite({
      name: definition.name,
      evalName: definition.name,
      cases: checked.dataset.cases,
      caseById: (id) => checked.dataset.byId.get(id),
      concurrency,
      hasChecks: false,
      declared: '',
      start: (signal) => startDefinitionRun(checked, signal),
      async runCase(run, evalCase) {
        const row = await run.runCase(evalCase);
        // Keep both slots occupied after the trials have already settled and passed.
        finished.push(row.caseId);
        if (finished.length === concurrency) full.resolve();
        await release.promise;
        expect(row.outcome).toBe('pass');
        return { status: 'pass' };
      },
    });
    const tests = isolatedTests(suite);
    const first = tests[0]?.run();
    await full.promise;
    const queued = [tests[2]?.run(stop.signal), tests[3]?.run(stop.signal)];
    await Promise.resolve();
    switch (cause) {
      case 'signal':
        stop.abort(new Error('runner cancelled'));
        break;
      case 'runTimeout':
        clock.mockReturnValue(windowMs + 1);
        break;
      case 'none':
        // Exactly at the deadline at close entry; a second clock read is already late.
        clock.mockReturnValueOnce(windowMs).mockReturnValue(windowMs + 1);
        break;
    }
    const closing = closeFirst ? suite.close() : undefined;
    void closing?.catch(() => {});
    release.resolve();
    try {
      const report = { status: 'skip', message: reason };
      expect(await Promise.all(queued)).toMatchObject([report, report]);
      await expect(first).resolves.toMatchObject({ status: 'pass' });
      const ended = closing ?? suite.close();
      if (cause === 'none') await expect(ended).resolves.toBeUndefined();
      else await expect(ended).rejects.toThrow(`run stopped early by ${cause}`);
      expect(filtered).toEqual([a, b]);
      const summary = reporter.events.find((event) => event.type === 'RunCompleted')?.summary;
      const stoppedBy = cause === 'none' ? undefined : cause;
      const expectedCases = stoppedBy === undefined ? [] : cases.slice(concurrency);
      expect(summary).toMatchObject({
        ok: stoppedBy === undefined,
        cases: { pass: 2, skip: expectedCases.length },
      });
      expect(summary?.stoppedBy).toBe(stoppedBy);
      const skipped = reporter.events
        .filter((event) => event.type === 'CaseCompleted')
        .slice(concurrency);
      expect(skipped).toMatchObject(
        expectedCases.map((caseId) => ({
          caseId,
          outcome: 'skip',
          reason,
          passes: 0,
          failures: 0,
          errors: 0,
        })),
      );
      expect(skipped.some((event) => Object.hasOwn(event, 'inputHash'))).toBe(false);
    } finally {
      await suite.close().catch(() => {});
      clock.mockRestore();
    }
  });

  it.each([false, true])('enforces the default case limit (abort: %s)', async (abort) => {
    const [a, b, c] = outOfWindow.caseIds;
    const stop = new AbortController();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const reporter = memoryReporter();
    const seen: string[] = [];
    const suite = createSuite(
      {
        name: 'default concurrency',
        dataset: { cases: [a, b, c].map((id) => ({ id, input: id, expected: id })) },
        async task(id) {
          if (id === a) entered.resolve();
          await release.promise;
          return id;
        },
        scorers: [equals],
        checks: [rate({ name: 'all cases' }).atLeast(1)],
      },
      {
        filter: ({ id }) => {
          seen.push(id);
          return true;
        },
        reporters: [reporter],
      },
    );
    const tests = isolatedTests(suite);
    const first = tests[0]?.run();
    try {
      await entered.promise;
      const second = tests[1]?.run(stop.signal);
      const third = tests[2]?.run();
      await Promise.resolve();
      expect(seen).toEqual([a]);
      if (abort) stop.abort();
      release.resolve();
      expect(await first).toMatchObject({ status: 'pass' });
      expect(await second).toMatchObject(
        abort ? { status: 'skip', message: 'case aborted' } : { status: 'pass' },
      );
      expect(await third).toMatchObject({ status: 'pass' });
      expect(seen).toEqual(abort ? [a, c] : [a, b, c]);
      expect(await tests[3]?.run()).toMatchObject({ status: abort ? 'skip' : 'pass' });
    } finally {
      release.resolve();
      if (abort) {
        await expect(suite.close()).rejects.toThrow(
          `set checks are partial: 1 of 3 cases skipped while they ran: "${b}" (case aborted)`,
        );
      } else {
        await suite.close();
      }
    }
    const summary = reporter.events.find((event) => event.type === 'RunCompleted')?.summary;
    expect(summary?.ok).toBe(!abort);
    expect(summary?.stoppedBy).toBeUndefined();
    if (abort) {
      expect(reporter.events).toContainEqual(
        expect.objectContaining({
          type: 'CaseCompleted',
          caseId: b,
          outcome: 'skip',
          reason: 'case aborted',
        }),
      );
    }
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
