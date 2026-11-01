import { describe, expect, it } from 'vitest';
import { createTestSuite } from '../src/adapter.js';
import { defineEval, runEval } from '../src/index.js';

// A large dataset must take time in proportion to its size. Both loops were quadratic: `runEval`
// took each case with `shift()` (100 000 cases: 13 s), and `it.for` looked for a duplicate name in
// every test that it had (100 000 rows: 23 s). The bounds are generous, so that a slow or busy CI
// machine passes; a quadratic loop is far over them.
const SIZE = 100_000;

describe('a dataset of 100 000 cases', () => {
  it('runs in runEval in a few seconds', { timeout: 60_000 }, async () => {
    const cases = Array.from({ length: SIZE }, (_, i) => ({ id: `case ${i}`, input: i }));
    const definition = defineEval({
      name: 'scale',
      dataset: { id: 'scale', cases },
      task: (input: number) => input,
      scorers: [{ name: 'any', version: '1', score: () => ({ value: 1, pass: true }) }],
    });
    const started = performance.now();
    const result = await runEval(definition);
    const seconds = (performance.now() - started) / 1000;
    expect(result.summary.cases.pass).toBe(SIZE);
    expect(seconds).toBeLessThan(15);
  });

  it('declares with it.for in a few seconds', { timeout: 60_000 }, () => {
    const rows = Array.from({ length: SIZE }, (_, i) => ({ id: `row ${i}` }));
    const started = performance.now();
    const suite = createTestSuite('scale', { task: (input: number) => input }, (it) => {
      it.for(rows)('$id', async ({ id }, { run }) => {
        await run(id.length);
      });
    });
    const seconds = (performance.now() - started) / 1000;
    expect(suite.tests).toHaveLength(SIZE);
    expect(seconds).toBeLessThan(5);
  });
});
