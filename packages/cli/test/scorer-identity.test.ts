import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { readHistory, renderReport, summarizeHistory } from '../src/index.js';

it('keeps delimiter-containing scorer identities separate', async () => {
  const { runs } = await readHistory([
    fileURLToPath(new URL('../../../spec/fixtures/cli/scorer-identity.jsonl', import.meta.url)),
  ]);
  const summary = summarizeHistory(runs);
  const rows = summary.evals[0]?.series[0]?.scoreDistributions;
  expect(rows?.map((row) => row.scorer)).toEqual(['review%40grade@v1', 'review@grade%40v1']);
  expect(rows?.map((row) => row.bins.map((bin) => bin.count))).toEqual([
    [1, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
  ]);
  for (const report of [JSON.stringify(summary), renderReport(summary)]) {
    expect(report).toContain('review%40grade@v1');
    expect(report).toContain('review@grade%40v1');
  }
});

const fixtures = new URL('../../../spec/fixtures/cli/', import.meta.url);
const labelCases = JSON.parse(readFileSync(new URL('scorer-labels.json', fixtures), 'utf8')) as {
  name: string;
  scores: { name: string; version: string; value: number; pass: boolean }[];
  labels: string[];
}[];
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
it.each(labelCases)('escapes scorer labels only for collisions: $name', async (row) => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-scorer-labels-'));
  folders.push(folder);
  const path = join(folder, 'history.jsonl');
  const events = readFileSync(new URL('scorer-identity.jsonl', fixtures), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  for (const event of events) if (event['type'] === 'TrialCompleted') event['scores'] = row.scores;
  writeFileSync(path, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  const { runs } = await readHistory([path]);
  const summary = summarizeHistory(runs);
  const distributions = summary.evals[0]?.series[0]?.scoreDistributions ?? [];
  expect(distributions.map((distribution) => distribution.scorer)).toEqual(row.labels);
  for (const score of row.scores)
    expect(runs[0]?.scores[score.name]?.[score.version]).toEqual([score.value]);
  expect(
    distributions.map((distribution) => distribution.bins.reduce((sum, bin) => sum + bin.count, 0)),
  ).toEqual(row.labels.map(() => 1));
  for (const report of [JSON.stringify(summary), renderReport(summary)])
    for (const label of row.labels) expect(report).toContain(label);
});
