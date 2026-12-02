import { expect, it } from 'vitest';
import { createSuite } from '../src/adapter.js';
import { evaluateCheck } from '../src/checks.js';
import type { CaseResult } from '../src/index.js';
import { rate, runEval } from '../src/index.js';
import { startRun } from '../src/run.js';
import { isolatedTests } from './adapter-support.js';
import { readSpec, type Step, scriptedEval } from './helpers.js';

const sampling = readSpec<{
  trials: number;
  rows: { steps: Step[]; errorRetries: number; complete: boolean }[];
}>('fixtures/trial-rate-completeness.json');
it.each(sampling.rows)('requires counted observations for $steps', async (row) => {
  for (const partialChecks of ['skip', 'fail'] as const) {
    const builder = rate({ name: 'absolute', over: 'trials' });
    const result = await runEval(
      scriptedEval(
        { a: row.steps },
        {
          trials: sampling.trials,
          verdict: { atLeast: 1 },
          earlyStop: false,
          errorRetries: row.errorRetries,
          checks: [
            builder.atLeast(1),
            rate({ name: 'baseline', over: 'trials' }).notWorseThan({ passes: 1, n: 1 }),
          ],
        },
      ),
      { partialChecks },
    );
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.checks.map((c) => c.outcome)).toEqual([
      row.complete ? 'pass' : partialChecks,
      row.complete ? 'pass' : partialChecks,
    ]);
    expect(result.summary.ok).toBe(row.complete);
    if (!row.complete) {
      for (const check of result.checks) {
        expect(check.reason).toBe('partial: 1 of 3 trials ran');
        expect(check.data).toEqual({ observed: 1, requested: 3 });
      }
    }
  }
});

it.each([false, true])(
  'attributes runtime skips only to their check slice (included %s)',
  async (included) => {
    let predicates = 0;
    const definition = scriptedEval(
      { a: ['pass'], b: ['pass'], u: ['skip'] },
      {
        checks: [
          rate({
            name: 'slice',
            where: (c) => {
              predicates++;
              return included || c.id !== 'u';
            },
          }).atLeast(1),
        ],
      },
    );
    const run = await startRun(definition);
    const a = definition.dataset.cases[0];
    const u = definition.dataset.cases[2];
    if (!(a && u)) throw new Error('missing fixture cases');
    await run.runCase(a);
    await run.runCase(u);
    const result = await run.finish();
    expect(result.checks[0]?.outcome).toBe('skip');
    expect(result.summary.ok).toBe(!included);
    expect(predicates).toBe(3);
  },
);

it('protects completed verdicts and counts from callers and earlier checks', async () => {
  const definition = scriptedEval(
    { a: ['fail'] },
    {
      checks: [
        {
          name: 'mutator',
          evaluate: (rows) => {
            const row = rows[0];
            if (!row) throw new Error('missing result');
            Reflect.set(row, 'outcome', 'pass');
            Reflect.set(row, 'passes', 100);
            Reflect.set(row, 'failures', 0);
            Reflect.set(row.trials[0] ?? {}, 'outcome', 'pass');
            return { value: 1, pass: true };
          },
        },
        rate({ name: 'later' }).atLeast(1),
      ],
    },
  );
  const run = await startRun(definition);
  const first = definition.dataset.cases[0];
  if (!first) throw new Error('missing case');
  const result = await run.runCase(first);
  Reflect.set(result, 'outcome', 'pass');
  Reflect.set(result, 'passes', 100);
  const final = await run.finish();
  expect(result.outcome).toBe('fail');
  expect(result.passes).toBe(0);
  expect(final.cases[0]?.outcome).toBe('fail');
  expect(final.cases[0]?.trials[0]?.outcome).toBe('fail');
  expect(final.checks[1]?.outcome).toBe('fail');
  expect(final.summary.ok).toBe(false);
});

const countRange = readSpec<{
  cases: number;
  rows: { why: string; trials: number; requested?: number; outcome: 'partial' | 'error' }[];
  excluded: {
    trials: number;
    cases: { id: string; outcome: 'xfail' | 'xpass'; passes: number; failures: number }[];
    outcome: 'skip';
    reason: string;
  };
}>('fixtures/trial-rate-count-range.json');

it.each(countRange.rows)('keeps requested sample counts writable: $why', async (row) => {
  for (const partialChecks of ['skip', 'fail'] as const) {
    const result = await runEval(
      scriptedEval(
        Object.fromEntries(
          Array.from({ length: countRange.cases }, (_, index) => [
            String(index),
            ['pass', 'skip'] as Step[],
          ]),
        ),
        {
          trials: row.trials,
          verdict: { atLeast: 1 },
          earlyStop: false,
          checks: [
            rate({ name: 'absolute', over: 'trials' }).atLeast(1),
            rate({ name: 'baseline', over: 'trials' }).notWorseThan({ passes: 1, n: 1 }),
          ],
        },
      ),
      { partialChecks },
    );
    expect(result.reporterErrors).toEqual([]);
    for (const check of result.checks) {
      expect(check.outcome).toBe(row.outcome === 'error' ? 'error' : partialChecks);
      if (row.outcome === 'error') {
        expect(check.errorClass).toBe('misuse');
        expect(check.reason).toMatch(/trials.*finite-double range.*use fewer cases or trials/);
        expect(check.data).toBeUndefined();
      } else {
        expect(check.data).toEqual({ observed: countRange.cases, requested: row.requested });
      }
    }
    expect(result.summary.ok).toBe(false);
  }
});

it('excludes xfail and xpass cases before checking requested-count overflow', () => {
  const control = countRange.excluded;
  const cases = control.cases.map((row) => ({ id: row.id, input: row.id, xfail: 'known' }));
  const results = new Map<string, CaseResult>(
    control.cases.map((row) => [
      row.id,
      {
        caseId: row.id,
        tags: [],
        outcome: row.outcome,
        trials: [],
        passes: row.passes,
        failures: row.failures,
        errors: 0,
      },
    ]),
  );
  for (const check of [
    rate({ name: 'absolute', over: 'trials' }).atLeast(1),
    rate({ name: 'baseline', over: 'trials' }).notWorseThan({ passes: 1, n: 1 }),
  ]) {
    for (const partial of ['skip', 'fail'] as const) {
      const result = evaluateCheck(check, cases, results, partial, control.trials, {
        skippedIds: new Set(),
        trials: [],
      });
      expect(result.outcome).toBe(control.outcome);
      expect(result.reason).toBe(control.reason);
      expect(result.errorClass).toBeUndefined();
      expect(result.data).toBeUndefined();
    }
  }
});

it('merges overlapping check slices once and reports runtime skips in dataset order', async () => {
  const visited: string[] = [];
  const where = (slice: string, id: string) => {
    visited.push(`${slice}:${id}`);
    return id !== 'u' && (slice === 'right' || id !== 'b');
  };
  const definition = scriptedEval({
    a: ['pass'],
    b: ['skip'],
    c: ['skip'],
    u: ['skip'],
    m: ['skip'],
  });
  const suite = createSuite({
    ...definition,
    dataset: {
      cases: definition.dataset.cases.map((row) =>
        row.id === 'm' ? { ...row, skip: 'marked' } : row,
      ),
    },
    checks: [
      {
        name: 'left',
        where({ id }) {
          return where(this.name, id);
        },
        evaluate() {
          throw new Error('a partial check must not evaluate');
        },
      },
      rate({ name: 'right', where: ({ id }) => where('right', id) }).atLeast(1),
    ],
  });
  for (const test of isolatedTests(suite)) await test.run();
  await expect(suite.close()).rejects.toThrow(
    /^set checks are partial: 2 of 4 cases skipped while they ran: "b" \([^)]+\), "c" \([^)]+\)\./,
  );
  expect(visited).toEqual(
    ['left', 'right'].flatMap((slice) => ['a', 'b', 'c', 'u'].map((id) => `${slice}:${id}`)),
  );
});
