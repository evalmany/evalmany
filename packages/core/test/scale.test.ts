import { describe, expect, it } from 'vitest';
import { createTestSuite } from '../src/adapter.js';
import { defineEval, runEval } from '../src/index.js';

// A large dataset must take time in proportion to its size. Both loops were quadratic: `runEval`
// took each case with `shift()` (100 000 cases: 13 s), and `it.for` looked for a duplicate name in
// every test that it had (100 000 rows: 23 s). A wall-clock bound fails on a slow CI machine, so the
// tests compare two sizes instead: 4 times the cases may take up to 8 times as long (linear work
// takes about 4 times, quadratic work about 16 times). Each size is timed as the best of a few
// runs, which removes most of the noise of a busy machine.

/** The shortest of `runs` timings of `work`, in ms. */
async function best(runs: number, work: () => unknown): Promise<number> {
  let shortest = Number.POSITIVE_INFINITY;
  for (let i = 0; i < runs; i++) {
    const started = performance.now();
    await work();
    shortest = Math.min(shortest, performance.now() - started);
  }
  return shortest;
}

function evalOf(size: number) {
  const cases = Array.from({ length: size }, (_, i) => ({ id: `case ${i}`, input: i }));
  return defineEval({
    name: 'scale',
    dataset: { id: 'scale', cases },
    task: (input: number) => input,
    scorers: [{ name: 'any', version: '1', score: () => ({ value: 1, pass: true }) }],
  });
}

function declare(size: number) {
  const rows = Array.from({ length: size }, (_, i) => ({ id: `row ${i}` }));
  return createTestSuite('scale', { task: (input: number) => input }, (it) => {
    it.for(rows)('$id', async ({ id }, { run }) => {
      await run(id.length);
    });
  });
}

describe('time grows in proportion to the number of cases', () => {
  it('in runEval', { timeout: 120_000 }, async () => {
    const small = evalOf(5_000);
    const large = evalOf(20_000);
    expect((await runEval(large)).summary.cases.pass).toBe(20_000);
    const ratio = (await best(3, () => runEval(large))) / (await best(3, () => runEval(small)));
    expect(ratio).toBeLessThan(8);
  });

  it('in it.for', { timeout: 120_000 }, async () => {
    expect(declare(20_000).tests).toHaveLength(20_000);
    const ratio = (await best(3, () => declare(80_000))) / (await best(3, () => declare(20_000)));
    expect(ratio).toBeLessThan(8);
  });
});
