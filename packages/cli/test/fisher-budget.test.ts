import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import type * as Statistics from '../src/model/stats.js';

vi.mock('../src/model/stats.js', async (original) => {
  const actual = await original<typeof Statistics>();
  return {
    ...actual,
    FisherBudget: class extends actual.FisherBudget {
      constructor(limit = 5) {
        super(limit);
      }
    },
    fallPValue: vi.fn(actual.fallPValue),
  };
});

import { main } from '../src/cli.js';
import { compareRuns, readHistory } from '../src/index.js';
import { FisherBudget, fallPValue } from '../src/model/stats.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const row = JSON.parse(readFileSync(new URL('fisher-budget.json', root), 'utf8')) as {
  series: string;
  caseId: string;
  error: string;
  short: { trials: number; basePasses: number; headFailures: number };
};
it('reserves all selected series before enumerating Fisher tails', async () => {
  let stderr = '';
  let stdout = '';
  const args = [
    'compare',
    ...['base', 'head'].map((side) => fileURLToPath(new URL(`fisher-budget-${side}.jsonl`, root))),
    '--no-gate-rate',
  ];
  expect(
    await main(args, {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    }),
  ).toBe(2);
  expect(stdout).toBe('');
  expect(stderr).toContain(row.series);
  expect(stderr).toContain(row.caseId);
  expect(stderr).toContain(row.error);
  expect(fallPValue).not.toHaveBeenCalled();
});
it('does not charge or enumerate an immediate exact tail', () => {
  const base = { passes: 0, failures: 10000000 };
  const head = { passes: 10000000, failures: 0 };
  const budget = new FisherBudget(0);
  budget.reserve(base, head, 'exact shortcut');
  expect(fallPValue(base, head)).toBe(1);
});

it('does not reserve a short flip even when its table alone would exceed the budget', async () => {
  const [base, head] = await Promise.all(
    ['base', 'head'].map((side) =>
      readHistory([fileURLToPath(new URL(`fisher-budget-${side}.jsonl`, root))]),
    ),
  );
  if (!(base && head)) throw new Error('missing Fisher inputs');
  for (const [history, side] of [
    [base, 'base'],
    [head, 'head'],
  ] as const) {
    const run = history.runs.find((entry) => entry.evalName === row.series);
    const testCase = run?.cases[0];
    if (!(run && testCase)) throw new Error('missing short Fisher series');
    run.policy = { ...run.policy, trials: row.short.trials };
    testCase.passes = side === 'base' ? row.short.basePasses : 0;
    testCase.failures = side === 'head' ? row.short.headFailures : 0;
  }
  const result = compareRuns(base.runs, head.runs);
  expect(
    result.evals.find((series) => series.name === row.series)?.flips[0]?.pValue,
  ).toBeUndefined();
  expect(result.evals.find((series) => series.name === 'one')?.flips[0]?.pValue).toBeCloseTo(1 / 6);
});
