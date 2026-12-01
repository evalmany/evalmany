import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const fixtures = new URL('../../../spec/fixtures/cli/replay-reports/', import.meta.url);
const rows = JSON.parse(readFileSync(new URL('cases.json', fixtures), 'utf8')) as {
  runner: string;
  version: string;
  kind: string;
  exitCode: number;
  report: string;
  accepted: boolean;
}[];
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

it.each(rows)('checks $runner@$version $kind before accepting replay', async (row) => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-replay-check-'));
  folders.push(folder);
  const output = join(folder, 'comparison.md');
  writeFileSync(output, 'Comparison first.\n');
  const history = new URL(row.accepted ? 'failed.jsonl' : 'passed.jsonl', fixtures);
  let stderr = '';
  const code = await main(
    [
      '_check-replay',
      row.runner,
      String(row.exitCode),
      fileURLToPath(new URL(row.report, fixtures)),
      fileURLToPath(history),
      'base',
      output,
    ],
    {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    },
  );
  expect(code, stderr).toBe(row.accepted ? 0 : 1);
  const outputText = readFileSync(output, 'utf8');
  expect(outputText.startsWith('Comparison first.\n')).toBe(true);
  expect(outputText.includes('Runner failure')).toBe(!row.accepted);
});

it.each(['vitest', 'jest', 'node-test'])(
  'refuses a missing or truncated %s report',
  async (runner) => {
    const folder = mkdtempSync(join(tmpdir(), 'trialkit-replay-check-'));
    folders.push(folder);
    const report = join(folder, 'report');
    const history = fileURLToPath(new URL('failed.jsonl', fixtures));
    for (const content of [undefined, '{"testResults": [']) {
      if (content !== undefined) writeFileSync(report, content);
      const output = join(folder, 'comparison.md');
      expect(
        await main(['_check-replay', runner, '1', report, history, 'base', output], {
          stdout: () => {},
          stderr: () => {},
        }),
      ).toBe(1);
      expect(readFileSync(output, 'utf8')).toContain('Runner failure');
    }
  },
);

it.each([0, 1, 2, 3, 4, 5])(
  'checks pytest exit %s independently of installation',
  async (status) => {
    const folder = mkdtempSync(join(tmpdir(), 'trialkit-replay-check-'));
    folders.push(folder);
    const history = fileURLToPath(new URL('failed.jsonl', fixtures));
    expect(
      await main(
        [
          '_check-replay',
          'pytest',
          String(status),
          '-',
          history,
          'base',
          join(folder, 'comparison.md'),
        ],
        { stdout: () => {}, stderr: () => {} },
      ),
    ).toBe(status <= 1 ? 0 : 1);
  },
);
