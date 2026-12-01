import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { compareRuns, readHistory, renderComparison } from '../src/index.js';
import { cli } from './helpers.js';

const root = new URL('../../../spec/fixtures/cli/histories/gate/', import.meta.url);
const path = (name: string) => fileURLToPath(new URL(`budget-${name}.jsonl`, root));

it('rejects a genuinely stopped baseline despite 100% observed verdict coverage', async () => {
  const base = (await readHistory([path('stopped-base')])).runs;
  const head = (await readHistory([path('complete-head')])).runs;
  expect(base[0]?.stoppedBy).toBe('tokenBudget');
  expect(base[0]?.cases.filter((item) => item.outcome === 'pass')).toHaveLength(1);
  for (const accept of [false, true]) {
    const result = compareRuns(base, head, { allowDatasetChange: accept, gateRate: false });
    expect(result.coverage).toMatchObject({ baseline: 1, compared: 1, ratio: 1 });
    expect(result.failed).toBe(true);
    expect(result.failureCategories).toEqual(['coverage']);
    expect(result.evals[0]?.failure?.baseStoppedBy).toBe('tokenBudget');
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(result, format);
      expect(text).toContain('the base run stopped early (tokenBudget)');
      expect(text).toContain('1 of 1 baseline case compared');
      expect(text).not.toContain('quality regression');
    }
    const output = await cli(
      'compare',
      path('stopped-base'),
      path('complete-head'),
      '--fail-on-regression',
      '--no-gate-rate',
      '--allow-missing-base',
      '--format=json',
      ...(accept ? ['--allow-dataset-change'] : []),
    );
    expect(output.code, output.stderr).toBe(1);
    expect(output.stderr).toContain('the base run stopped early (tokenBudget)');
    expect(JSON.parse(output.stdout).failureCategories).toEqual(['coverage']);
  }
  const removal = compareRuns(base, [], { allowRemoved: ['budget-probe'] });
  expect(removal.failed).toBe(true);
  expect(renderComparison(removal)).toContain('base run stopped early (tokenBudget)');
});

it('keeps a completed baseline quality failure comparable', async () => {
  const base = (await readHistory([path('quality-base')])).runs;
  const head = (await readHistory([path('complete-head')])).runs;
  expect(base[0]?.ok).toBe(false);
  expect(base[0]?.stoppedBy).toBeUndefined();
  expect(compareRuns(base, head).failed).toBe(false);
  expect(
    (await cli('compare', path('quality-base'), path('complete-head'), '--fail-on-regression'))
      .code,
  ).toBe(0);
});
