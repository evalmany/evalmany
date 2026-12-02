import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { createSuite } from '../src/adapter.js';
import { type CasePredicate, rate, runEval } from '../src/index.js';
import { readSpec } from './helpers.js';

const fixture = readSpec<{
  kinds: ('async' | 'awaitable' | 'rejected')[];
  filterTaskCalls: number;
  whereOutcome: string;
  whereErrorClass: string;
}>('fixtures/sync-predicates.json');
const base = {
  name: 'predicates',
  dataset: { cases: [{ id: 'a', input: 'a' }] },
  task: () => 'ok',
  scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
};
function predicate(kind: string): CasePredicate {
  let callback: () => Promise<boolean>;
  if (kind === 'async') callback = async () => false;
  else if (kind === 'awaitable') callback = () => Promise.resolve(false);
  else callback = () => Promise.reject(new Error('predicate failed'));
  return callback as unknown as CasePredicate;
}

it.each(fixture.kinds)(
  'refuses an %s filter before task execution without leaking rejection',
  async (kind) => {
    let calls = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => {
      unhandled.push(error);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        runEval(
          {
            ...base,
            task: () => {
              calls++;
              return 'ok';
            },
          },
          { filter: predicate(kind) },
        ),
      ).rejects.toThrow(/filter.*(async|awaitable|thenable)/);
      await nextTurn();
      expect(calls).toBe(fixture.filterTaskCalls);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  },
);

it('rejects known async filters and selectors when options are created', () => {
  expect(() => createSuite(base, { filter: predicate('async') })).toThrow(/filter.*async/);
  expect(() => rate({ name: 'all', where: predicate('async') })).toThrow(/where.*async/);
});

it.each(fixture.kinds.filter((kind) => kind !== 'async'))(
  'refuses an %s check selector as misuse',
  async (kind) => {
    const result = await runEval({
      ...base,
      checks: [rate({ name: 'all', where: predicate(kind) }).atLeast(1)],
    });
    expect(result.checks[0]).toMatchObject({
      outcome: fixture.whereOutcome,
      errorClass: fixture.whereErrorClass,
    });
    expect(result.summary.ok).toBe(false);
    await nextTurn();
  },
);
