import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { changes, metricMeans } from '../src/model/usage.js';
import { readHistory } from '../src/read/history.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const row = JSON.parse(readFileSync(new URL('finite-metrics.json', root), 'utf8')) as {
  base: number[];
  head: number[];
  mean: number;
  overflowDelta: { base: number; head: number };
};
const folders: string[] = [];
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});
it('keeps a representable metric mean finite in reports and comparisons', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'evalmany-finite-metrics-'));
  folders.push(folder);
  const paths = [row.base, row.head].map((values, index) => {
    const events = readFileSync(new URL('replay-reports/passed.jsonl', root), 'utf8')
      .trim()
      .split('\n')
      .flatMap((line) => {
        const event = { ...JSON.parse(line), runId: String(index) };
        if (event.type !== 'CaseStarted') return [event];
        return [
          event,
          ...values.map((value, trial) => ({
            ...event,
            type: 'TrialCompleted',
            trial: trial + 1,
            outcome: 'pass',
            scores: [],
            durationMs: 1,
            metrics: { m: value },
          })),
        ];
      });
    const path = join(folder, `${index}.jsonl`);
    writeFileSync(path, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    return path;
  });
  expect(metricMeans((await readHistory([paths[1] ?? ''])).runs)).toEqual({ m: row.mean });
  for (const format of ['json', 'markdown']) {
    for (const command of ['report', 'compare']) {
      let output = '';
      let error = '';
      const code = await main(
        [command, ...(command === 'compare' ? paths : paths.slice(1)), '--format', format],
        {
          stdout: (text) => {
            output += text;
          },
          stderr: (text) => {
            error += text;
          },
        },
      );
      expect(code, error).toBe(0);
      expect(output).not.toContain('Infinity');
      if (format === 'json' && command === 'compare')
        expect(JSON.parse(output).evals[0].metrics.m.head).toBe(row.mean);
    }
  }
});
it('refuses an unrepresentable known metric delta explicitly', () => {
  expect(() => changes({ m: row.overflowDelta.base }, { m: row.overflowDelta.head })).toThrow(
    /m.*finite.*rescale/,
  );
});
