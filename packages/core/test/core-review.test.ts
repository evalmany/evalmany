import { afterEach, expect, it, vi } from 'vitest';
import { createSuite, createTestSuite } from '../src/adapter.js';
import { runEval, type TrialkitEvent } from '../src/index.js';
import { readSpec } from './helpers.js';

const deadline = readSpec<{
  runTimeoutMs: number;
  trialTimeoutMs: number;
  rows: {
    elapsedMs: number;
    ok: boolean;
    stoppedBy?: string;
    taskCalls: number;
    scorerCalls: number;
  }[];
}>('fixtures/run-deadline.json');

afterEach(() => vi.restoreAllMocks());

it.each(deadline.rows)(
  'checks the run deadline at $elapsedMs ms without its timer',
  async (row) => {
    let now = 0;
    let taskCalls = 0;
    let scorerCalls = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const result = await runEval(
      {
        name: 'deadline',
        dataset: { cases: ['a', 'b'].map((id) => ({ id, input: id })) },
        task: () => {
          taskCalls++;
          now = row.elapsedMs;
          return 'ok';
        },
        scorers: [
          {
            name: 'pass',
            version: '1',
            score: () => {
              scorerCalls++;
              return { value: 1, pass: true };
            },
          },
        ],
      },
      { runTimeoutMs: deadline.runTimeoutMs, trialTimeoutMs: deadline.trialTimeoutMs },
    );
    expect(result.summary.ok).toBe(row.ok);
    expect(result.summary.stoppedBy).toBe(row.stoppedBy);
    expect(taskCalls).toBe(row.taskCalls);
    expect(scorerCalls).toBe(row.scorerCalls);
    expect(result.reporterErrors).toEqual([]);
  },
);

it('records caller abort after a decided verdict without a later case', async () => {
  const contract = readSpec<{
    trials: number;
    atLeast: number;
    earlyStop: boolean;
    ok: boolean;
    stoppedBy: string;
    typescriptCase: { outcome: string; passes: number; errors: number; failures: number };
  }>('fixtures/signal-after-verdict.json');
  const controller = new AbortController();
  let calls = 0;
  const result = await runEval(
    {
      name: 'cancelled',
      dataset: { cases: [{ id: 'a', input: 'a' }] },
      task: () => {
        if (++calls === 2) controller.abort();
        return 'ok';
      },
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      trials: contract.trials,
      verdict: { atLeast: contract.atLeast },
      earlyStop: contract.earlyStop,
    },
    { signal: controller.signal },
  );
  expect(result.cases[0]).toMatchObject(contract.typescriptCase);
  expect(result.summary.ok).toBe(contract.ok);
  expect(result.summary.stoppedBy).toBe(contract.stoppedBy);
  expect(calls).toBe(2);
});

it.each(['definition', 'body'])(
  'closes a %s suite without caller-cancellation evidence',
  async (form) => {
    const contract = readSpec<{ caseIds: string[]; events: string[]; ok: boolean }>(
      'fixtures/suite-close.json',
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: TrialkitEvent[] = [];
    const reporters = [{ onEvent: (event: TrialkitEvent) => void events.push(event) }];
    const work = async () => {
      entered.resolve();
      await release.promise;
      return 'ok';
    };
    const suite =
      form === 'definition'
        ? createSuite(
            {
              name: 'closed',
              dataset: { cases: contract.caseIds.map((id) => ({ id, input: id })) },
              task: work,
              scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
            },
            { reporters },
          )
        : createTestSuite('closed', { task: () => 'ok', reporters }, (evalIt) => {
            for (const id of contract.caseIds) {
              evalIt(id, async () => {
                await work();
              });
            }
          });
    const first = suite.tests[0];
    if (first === undefined) throw new Error('missing first case');
    const running = Promise.allSettled([first.run()]);
    await entered.promise;
    try {
      await expect(suite.close()).resolves.toBeUndefined();
      expect(events.map((event) => event.type)).toEqual(contract.events);
      const completed = events.at(-1);
      expect(completed?.type).toBe('RunCompleted');
      if (completed?.type !== 'RunCompleted') throw new Error('missing run completion');
      expect(completed.summary.ok).toBe(contract.ok);
      expect(completed.summary.stoppedBy).toBeUndefined();
    } finally {
      release.resolve();
      await running;
    }
  },
);

interface AbortOrigin {
  caseIds: string[];
  concurrency: number;
  trials: number;
  errorRetries: number[];
  reason: string;
  caller: { ok: boolean; stoppedBy: string };
  close: { ok: boolean; stoppedBy?: string };
}

const abortOrigin = readSpec<AbortOrigin>('fixtures/abort-origin.json');

it.each([1, abortOrigin.concurrency])(
  'records a caller cut of trial one with no retries at concurrency %s',
  async (concurrency) => {
    const controller = new AbortController();
    let calls = 0;
    let scores = 0;
    const result = await runEval(
      {
        name: 'first trial abort',
        dataset: { cases: [{ id: 'a', input: 'a' }] },
        trials: abortOrigin.trials,
        errorRetries: 0,
        task: () => {
          calls++;
          controller.abort(new Error(abortOrigin.reason));
          return 'ok';
        },
        scorers: [
          {
            name: 'pass',
            version: '1',
            score: () => {
              scores++;
              return { value: 1, pass: true };
            },
          },
        ],
      },
      { signal: controller.signal, concurrency },
    );
    expect(calls).toBe(1);
    expect(scores).toBe(0);
    expect(result.cases[0]).toMatchObject({ outcome: 'error', errors: 1 });
    expect(result.summary).toMatchObject(abortOrigin.caller);
  },
);

it.each(
  (['close', 'caller'] as const).flatMap((action) =>
    abortOrigin.errorRetries.map((errorRetries) => ({ action, errorRetries })),
  ),
)(
  'distinguishes $action during concurrent work with $errorRetries retries',
  async ({ action, errorRetries }) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    const events: TrialkitEvent[] = [];
    let calls = 0;
    const suite = createSuite(
      {
        name: `parallel ${action}`,
        dataset: { cases: abortOrigin.caseIds.map((id) => ({ id, input: id })) },
        trials: abortOrigin.trials,
        errorRetries,
        task: async () => {
          if (++calls === abortOrigin.caseIds.length) entered.resolve();
          await release.promise;
          return 'ok';
        },
        scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      },
      {
        concurrency: abortOrigin.concurrency,
        reporters: [{ onEvent: (event) => void events.push(event) }],
      },
    );
    const first = suite.tests[0];
    if (first === undefined) throw new Error('missing first case');
    const running = Promise.allSettled([first.run(controller.signal)]);
    await entered.promise;
    try {
      if (action === 'caller') {
        controller.abort(new Error(abortOrigin.reason));
        await running;
        await expect(suite.close()).rejects.toThrow('run stopped early by signal');
      } else {
        await expect(suite.close()).resolves.toBeUndefined();
      }
      expect(calls).toBe(abortOrigin.caseIds.length);
      const completed = events.at(-1);
      if (completed?.type !== 'RunCompleted') throw new Error('missing run completion');
      expect(completed.summary.ok).toBe(abortOrigin[action].ok);
      expect(completed.summary.stoppedBy).toBe(abortOrigin[action].stoppedBy);
    } finally {
      release.resolve();
      await running;
      await suite.close().catch(() => undefined);
    }
  },
);
