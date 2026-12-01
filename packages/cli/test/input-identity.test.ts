import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { compareRuns, readHistory, renderReport, summarizeHistory } from '../src/index.js';

it('separates known input changes from flips and variability', async () => {
  const { runs } = await readHistory([
    fileURLToPath(new URL('../../../spec/fixtures/cli/case-input-change.jsonl', import.meta.url)),
  ]);
  const summary = summarizeHistory(runs);
  const series = summary.evals[0]?.series[0];
  expect(series?.flips).toMatchObject({
    inputChanged: ['a'],
    cases: [{ caseId: 'b' }, { caseId: 'c' }],
  });
  expect(series?.caseConsistency.map((bin) => bin.count)).toEqual([1, 0, 2, 0, 0, 1]);
  expect(renderReport(summary, 'markdown')).toContain('Input changed: a');
  expect(renderReport(summary)).toContain('Input changed: a');
  const comparison = compareRuns(runs.slice(0, 1), runs.slice(1));
  expect(comparison.evals[0]?.cases.inputChanged).toEqual(['a']);
  expect(comparison.evals[0]?.flips.map((flip) => flip.caseId)).toEqual(['b', 'c']);
});
