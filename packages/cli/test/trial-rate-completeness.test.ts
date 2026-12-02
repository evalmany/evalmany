import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runEval, type TrialPolicy } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { expect, it } from 'vitest';
import { compareRuns, readHistory, renderComparison } from '../src/index.js';
import { cli, withTempDir } from './helpers.js';
import { exact } from './history.js';

type Step = 'pass' | 'fail' | 'skip';
type Sample = { trials: number; earlyStop: boolean; steps: Step[]; observed: number };

const root = new URL('../../../spec/fixtures/', import.meta.url);
const fixture: {
  trials: number;
  rows: { steps: string[]; complete: boolean; observed: number; history: string }[];
  comparison: { cases: number; referenceHistory: string };
  comparePolicies: { name: string; base: Sample; head: Sample; apart: boolean }[];
  flip: { trials: number; short: string; complete: string; shortHead: Step[] };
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

async function record(
  path: string,
  policy: TrialPolicy,
  script: Record<string, readonly Step[]>,
): Promise<void> {
  const result = await runEval(
    {
      ...policy,
      name: 'sampling',
      dataset: {
        id: 'sampling',
        cases: Object.keys(script).map((id) => ({
          id,
          input: id,
          expected: 'right',
          tags: id === fixture.flip.short ? ['regression'] : [],
        })),
      },
      scorers: [exact],
      task(_input, ctx) {
        const step = script[ctx.caseId]?.[ctx.trial - 1];
        if (step === 'skip') return ctx.skip('no observation');
        if (!step) throw new Error('unexpected trial');
        return step === 'pass' ? 'right' : 'wrong';
      },
    },
    { reporters: [jsonlFile({ path })] },
  );
  expect(result.reporterErrors).toEqual([]);
}

it.each(fixture.comparePolicies)('$name', async ({ base, head, apart }) => {
  await withTempDir('trialkit-policy-evidence-', async (dir) => {
    const before = join(dir, 'base.jsonl');
    const after = join(dir, 'head.jsonl');
    for (const [path, { trials, earlyStop, steps }] of [
      [before, base],
      [after, head],
    ] as const) {
      await record(path, { trials, earlyStop, verdict: { atLeast: 1 } }, { sample: steps });
    }
    const output = await cli('compare', before, after, '--fail-on-regression', '--format=json');
    expect(output.code, output.stderr).toBe(0);
    const result = JSON.parse(output.stdout);
    const series = result.evals[0];
    expect(series.coverage).toMatchObject({ compared: 1, baseline: 1, ratio: 1 });
    expect(series.failure).toBeNull();
    const rates = series.rates.paired;
    expect(rates).toMatchObject({ baseTrials: base.observed, headTrials: head.observed });
    expect(rates.change === null).toBe(apart);
    if (apart) expect(rates.reason).toContain('stopping depends on the outcomes');
  });
});

it('reports a tagged short flip without Fisher evidence and keeps a complete flip', async () => {
  await withTempDir('trialkit-short-flip-', async (dir) => {
    const { trials, short, complete, shortHead } = fixture.flip;
    const before = join(dir, 'base.jsonl');
    const after = join(dir, 'head.jsonl');
    const policy = { trials, earlyStop: false, verdict: 'all' } as const;
    const passing = Array<Step>(trials).fill('pass');
    await record(before, policy, { [short]: passing, [complete]: passing });
    await record(after, policy, {
      [short]: shortHead,
      [complete]: Array<Step>(trials).fill('fail'),
    });
    const base = (await readHistory([before])).runs;
    const head = (await readHistory([after])).runs;
    const result = compareRuns(base, head, { gateRate: false, gateFlips: 'none' });
    const flips = result.evals[0]?.flips;
    const shortFlip = flips?.find((item) => item.caseId === short);
    expect(shortFlip?.head).toMatchObject({ outcome: 'fail', failures: 1 });
    expect(shortFlip?.pValue).toBeUndefined();
    expect(flips?.find((item) => item.caseId === complete)?.pValue).toBeLessThan(0.05);
    expect(renderComparison(result)).toContain(`not gated): ${complete}`);
    const output = await cli(
      'compare',
      before,
      after,
      '--fail-on-regression',
      '--no-gate-rate',
      '--format=json',
    );
    expect(output.code).toBe(1);
    expect(JSON.parse(output.stdout).failureCategories).toEqual(['quality-regression']);
  });
});
