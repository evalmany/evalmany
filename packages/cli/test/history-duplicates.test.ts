import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readHistory } from '../src/read/history.js';

it('keeps the last duplicate case and check and warns once', async () => {
  const row = JSON.parse(
    await readFile(
      new URL('../../../spec/fixtures/read-runs/cli-duplicate-results.json', import.meta.url),
      'utf8',
    ),
  );
  const common = { schemaVersion: 1, runId: 'r', time: '2026-11-01T00:00:00Z' };
  const events = [
    {
      ...common,
      type: 'RunStarted',
      evalName: 'a',
      dataset: { id: 'd', hash: 'h', size: 1 },
      library: { name: 'test', version: '1' },
      policy: { trials: 1, verdict: 'all', earlyStop: false, errorRetries: 0 },
      labels: {},
    },
    ...row.cases.map((item: object) => ({ ...common, type: 'CaseCompleted', ...item })),
    ...row.checks.map((item: object) => ({ ...common, type: 'CheckCompleted', ...item })),
    { ...common, type: 'RunCompleted', summary: { ok: true } },
  ];
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-duplicate-'));
  try {
    const file = join(dir, 'run.jsonl');
    await writeFile(file, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    const history = await readHistory([file]);
    expect(history.warnings).toHaveLength(1);
    expect(history.warnings[0]).toContain('duplicate case id or set check name');
    expect(history.runs[0]?.cases.map(({ outcome }) => outcome)).toEqual([row.expectedCase]);
    expect(history.runs[0]?.checks.map(({ outcome }) => outcome)).toEqual([row.expectedCheck]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
