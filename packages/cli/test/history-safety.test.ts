import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const rows = JSON.parse(readFileSync(new URL('input-preparation.json', root), 'utf8')) as {
  name: string;
  base: string;
  allowMissing: boolean;
  gate: boolean;
  exitCode: number;
  inputStatus?: string;
}[];
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

it.each(rows)('$name', async (row) => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-history-safety-'));
  folders.push(folder);
  let base = join(folder, row.base === 'missing-file' ? 'base.jsonl' : 'base');
  if (row.base.startsWith('dangling-')) {
    mkdirSync(base);
    const link = join(base, 'dangling.jsonl');
    symlinkSync(join(folder, 'missing-target.jsonl'), link, 'file');
    if (row.base === 'dangling-file') base = link;
  } else if (!row.base.startsWith('missing')) {
    mkdirSync(base);
    writeFileSync(join(base, 'bad.jsonl'), 'not JSON\n');
    if (row.base === 'mixed') {
      const events = readFileSync(new URL('histories/gate/base.jsonl', root), 'utf8')
        .trim()
        .split('\n')
        .filter((line) => JSON.parse(line).runId === 'a-base');
      writeFileSync(join(base, 'good.jsonl'), `${events.join('\n')}\n`);
    }
  }
  let stderr = '';
  let stdout = '';
  const code = await main(
    [
      'compare',
      base,
      fileURLToPath(new URL('histories/gate/head-configured.jsonl', root)),
      '--format',
      'json',
      '--no-gate-rate',
      ...(row.allowMissing ? ['--allow-missing-base'] : []),
      ...(row.gate ? ['--fail-on-regression'] : []),
    ],
    {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
  );
  expect(code, stderr).toBe(row.exitCode);
  if (row.gate && !row.base.startsWith('missing'))
    expect(stderr).toContain(row.inputStatus ?? 'unusable');
  if (row.inputStatus !== undefined) expect(stdout).toBe('');
});
