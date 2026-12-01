import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { readHistory, summarizeHistory } from '../src/index.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const rows = JSON.parse(readFileSync(new URL('histogram-boundaries.json', root), 'utf8')) as {
  value: number;
  bin: number;
}[];
it('snaps only binary64-scale histogram roundoff', async () => {
  const source = (await readHistory([fileURLToPath(new URL('replay-reports/passed.jsonl', root))]))
    .runs[0];
  if (!source) throw new Error('missing histogram fixture run');
  for (const row of rows) {
    const summary = summarizeHistory([{ ...source, scores: { boundary: { '1': [row.value] } } }]);
    const bins = summary.evals[0]?.series[0]?.scoreDistributions[0]?.bins;
    expect(
      bins?.map((bin) => bin.count),
      String(row.value),
    ).toEqual(Array.from({ length: 10 }, (_, index) => Number(index === row.bin)));
  }
});
