import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { compareRuns, readHistory } from '../src/index.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const rows = JSON.parse(readFileSync(new URL('config-promotion.json', root), 'utf8')) as {
  by: string[];
  baseConfig: string[];
  headConfig: string[];
  expectedBy: string[];
  compared: number;
}[];
const folders: string[] = [];
afterEach(() => {
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});
it.each(rows)('normalizes pairing in model and command: $by, $baseConfig', async (row) => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-promotion-'));
  folders.push(folder);
  const paths = ['base', 'head'].map((side, index) => {
    const config = { cohort: 'shared', side: index === 0 ? 'blue' : 'green' };
    const configHash = `sha256:${createHash('sha256').update(JSON.stringify(config)).digest('hex')}`;
    const events = readFileSync(new URL('replay-reports/passed.jsonl', root), 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const event = JSON.parse(line);
        return {
          ...event,
          runId: side,
          ...(event.type === 'RunStarted' && { config, configHash, labels: { model: 'm' } }),
        };
      });
    const path = join(folder, `${side}.jsonl`);
    writeFileSync(path, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    return path;
  });
  const base = await readHistory([paths[0] ?? '']);
  const head = await readHistory([paths[1] ?? '']);
  const model = compareRuns(base.runs, head.runs, {
    by: row.by,
    baseConfig: row.baseConfig,
    headConfig: row.headConfig,
    gateRate: false,
    minCoverage: 0.5,
  });
  expect(model.by).toEqual(row.expectedBy);
  expect(model.evals).toHaveLength(row.compared);
  if (row.compared) {
    expect(model.evals[0]?.base.runId).toBe('base');
    expect(model.evals[0]?.head.runId).toBe('head');
    expect(model.coverage.ratio).toBe(1);
    expect(model.failed).toBe(false);
  }
  let stdout = '';
  const code = await main(
    [
      'compare',
      ...paths,
      '--by',
      row.by.join(','),
      ...row.baseConfig.flatMap((value) => ['--base-config', value]),
      ...row.headConfig.flatMap((value) => ['--head-config', value]),
      '--format',
      'json',
      '--fail-on-regression',
      '--no-gate-rate',
      '--min-coverage',
      '0.5',
    ],
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: () => {},
    },
  );
  expect(code).toBe(row.compared ? 0 : 1);
  expect(JSON.parse(stdout)).toEqual(model);
});
