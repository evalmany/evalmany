import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { cli, withTempDir } from './helpers.js';

const { cases, error } = JSON.parse(
  await readFile(new URL('../../../spec/fixtures/cli/run-errors.json', import.meta.url), 'utf8'),
) as {
  cases: { side: 'base' | 'head'; args: string[]; diagnostic: string }[];
  error: { errorClass: string; message: string };
};

async function writeRun(path: string, runId: string, broken: boolean) {
  const events = [
    {
      type: 'RunStarted',
      evalName: 'check',
      labels: {},
      dataset: { id: 'one', hash: 'same', size: 1 },
      library: { name: 'evalmany', version: '0.1.0' },
      policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
    },
    { type: 'CaseStarted', caseId: 'one', tags: [] },
    { type: 'TrialStarted', caseId: 'one', trial: 1 },
    { type: 'TrialCompleted', caseId: 'one', trial: 1, outcome: 'pass', scores: [], durationMs: 0 },
    { type: 'CaseCompleted', caseId: 'one', outcome: 'pass', passes: 1, failures: 0, errors: 0 },
    { type: 'RunCompleted', summary: { ok: !broken, ...(broken && { error }) } },
  ];
  const lines = events.map((event) =>
    JSON.stringify({ schemaVersion: 1, runId, time: '2026-10-01T00:00:00.000Z', ...event }),
  );
  await writeFile(path, `${lines.join('\n')}\n`);
}

it.each(cases)('refuses run-level errors in the $side', async ({ side, args, diagnostic }) => {
  await withTempDir('evalmany-run-error-', async (dir) => {
    const base = join(dir, 'base.jsonl');
    const head = join(dir, 'head.jsonl');
    await writeRun(base, 'base-id', side === 'base');
    await writeRun(head, 'head-id', side === 'head');
    expect(await cli('compare', base, head, ...args)).toEqual({
      code: 1,
      stdout: '',
      stderr: `evalmany: ${diagnostic}\n`,
    });
  });
});
