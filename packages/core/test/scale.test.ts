import { describe, expect, it } from 'vitest';
import { createSuiteScopes, createTestSuite } from '../src/adapter.js';
import { defineEval, runEval } from '../src/index.js';
import { growth, LIMIT } from './growth.js';

// A large dataset must take time in proportion to its size. Both loops were quadratic: `runEval`
// took each case with `shift()` (100 000 cases: 13 s), and `it.for` looked for a duplicate name in
// every test that it had (100 000 rows: 23 s). Each test here runs the same number of cases twice:
// in many small datasets, and in a few large ones. It compares the CPU time of the two (see
// `growth.ts` for the method, and for why the tests have no Vitest time limit).

/** A run of `size` cases that all pass, or that are all skipped. It checks the outcome of each. */
function runOf(size: number, mark: { skip: string } | undefined) {
  const cases = Array.from({ length: size }, (_, i) => ({ id: `case ${i}`, input: i, ...mark }));
  const definition = defineEval({
    name: 'scale',
    dataset: { id: 'scale', cases },
    task: (input: number) => input,
    scorers: [{ name: 'any', version: '1', score: () => ({ value: 1, pass: true }) }],
  });
  const outcome = mark ? 'skip' : 'pass';
  return async () => {
    const { summary } = await runEval(definition);
    expect(summary.cases[outcome]).toBe(size);
  };
}

let suiteNumber = 0;
function declare(size: number) {
  const rows = Array.from({ length: size }, (_, i) => ({ id: `row ${i}` }));
  const suite = createTestSuite(
    `scale ${++suiteNumber}`,
    { task: (input: number) => input },
    (evalIt) => {
      evalIt.for(rows)('$id', async ({ id }, { run }) => {
        await run(id.length);
      });
    },
  );
  expect(suite.testsFor(createSuiteScopes()(undefined))).toHaveLength(size);
}

describe('the cost of a case does not grow with the number of cases', () => {
  it('in runEval, for cases that run', { timeout: 0 }, async () => {
    const sizes = { small: 2_500, large: 10_000, total: 20_000 };
    expect(await growth((size) => runOf(size, undefined), sizes)).toBeLessThan(LIMIT);
  });

  // A skipped case costs so little that the loop over the cases is most of the work. A run of cases
  // that run does not show a slow loop: `shift()` costs 30 us for each of 20 000 cases, and a case
  // that runs costs 50 us.
  it('in runEval, for cases that are skipped', { timeout: 0 }, async () => {
    const sizes = { small: 12_500, large: 100_000, total: 200_000 };
    const ratio = await growth((size) => runOf(size, { skip: 'on purpose' }), sizes);
    expect(ratio).toBeLessThan(LIMIT);
  });

  it('in it.for', { timeout: 0 }, async () => {
    const sizes = { small: 10_000, large: 80_000, total: 160_000 };
    expect(await growth((size) => async () => declare(size), sizes)).toBeLessThan(LIMIT);
  });
});
