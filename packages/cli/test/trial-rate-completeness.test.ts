import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { compareRuns, readHistory, renderComparison } from '../src/index.js';
import { cli } from './helpers.js';

const root = new URL('../../../spec/fixtures/', import.meta.url);
const fixture: {
  trials: number;
  rows: { steps: string[]; complete: boolean; observed: number; history: string }[];
  comparison: { cases: number; referenceHistory: string };
} = JSON.parse(readFileSync(new URL('trial-rate-completeness.json', root), 'utf8'));
const rows = fixture.rows.flatMap((row) =>
  (['base', 'head'] as const).flatMap((side) =>
    [false, true].map((disabled) => ({ ...row, side, disabled })),
  ),
);

it.each(rows)('compares $steps in $side with rate gate disabled=$disabled', async (row) => {
  const sample = fileURLToPath(new URL(row.history, root));
  const reference = fileURLToPath(new URL(fixture.comparison.referenceHistory, root));
  const [basePath, headPath] = row.side === 'base' ? [sample, reference] : [reference, sample];
  const base = (await readHistory([basePath])).runs;
  const head = (await readHistory([headPath])).runs;
  const result = compareRuns(base, head, { gateRate: !row.disabled });
  const series = result.evals[0];
  expect(series).toBeDefined();
  expect(result.coverage).toMatchObject({ compared: 6, baseline: 6, ratio: 1 });
  expect(series?.flips).toEqual([]);
  expect(series?.rates.cases.base).toMatchObject({ passes: 6, n: 6 });
  expect(series?.rates.cases.head).toMatchObject({ passes: 6, n: 6 });
  expect(series?.rates.trials[row.side]?.n).toBe(fixture.comparison.cases * row.observed);
  const categories: string[] = [];
  if (!row.disabled) {
    if (!row.complete) categories.push('coverage');
    else if (row.side === 'base') categories.push('quality-regression');
  }
  if (!row.complete) {
    expect(series?.rates.paired.change).toBeNull();
    expect(series?.rates.paired.reason).toContain(`${row.side} case "c0": 1 of 3 counted trials`);
    expect(series?.rates.paired.reason).toContain(`${row.side} case "c5": 1 of 3 counted trials`);
    expect(series?.failure?.partialTrials).toBe(
      row.disabled ? undefined : series?.rates.paired.reason,
    );
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(result, format);
      expect(text).toContain('1 of 3 counted trials');
      expect(text).not.toContain('quality regression');
    }
  } else {
    expect(series?.rates.paired.change).not.toBeNull();
    expect(series?.rates.paired.reason).toBeUndefined();
  }
  expect(result.failureCategories).toEqual(categories);
  const output = await cli(
    'compare',
    basePath,
    headPath,
    '--fail-on-regression',
    '--format=json',
    ...(row.disabled ? ['--no-gate-rate'] : []),
  );
  expect(output.code, output.stderr).toBe(categories.length ? 1 : 0);
  expect(JSON.parse(output.stdout).failureCategories).toEqual(categories);
});

it.each(['base', 'head'] as const)(
  'uses the requested trial count of %s, not the other side',
  async (side) => {
    const first = fixture.rows[0];
    if (!first) throw new Error('missing shared short sample');
    const sample = (await readHistory([fileURLToPath(new URL(first.history, root))])).runs;
    const reference = (
      await readHistory([fileURLToPath(new URL(fixture.comparison.referenceHistory, root))])
    ).runs;
    const run = sample[0];
    if (!run) throw new Error('missing shared short sample');
    run.policy = { ...run.policy, trials: 1 };
    const result =
      side === 'base' ? compareRuns(sample, reference) : compareRuns(reference, sample);
    expect(result.evals[0]?.rates.paired.change).not.toBeNull();
    expect(result.evals[0]?.failure?.partialTrials).toBeUndefined();
  },
);
