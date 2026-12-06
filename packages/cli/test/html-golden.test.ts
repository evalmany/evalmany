import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const fixtures = new URL('../../../spec/fixtures/cli/', import.meta.url);
const bin = fileURLToPath(new URL('../dist/esm/bin.js', import.meta.url));

const numericRows = JSON.parse(
  readFileSync(new URL('report-html-numbers.json', fixtures), 'utf8'),
) as { eval: string; sha256: string; fragments: string[] }[];

it('writes the same UTF-8 HTML as the shared golden', () => {
  const result = spawnSync(
    process.execPath,
    [bin, 'report', 'report-html.jsonl', '--by', 'model', '--k', '1', '--out', '-'],
    { cwd: fixtures },
  );
  expect(result.stderr.toString()).toBe('');
  expect(result.status).toBe(0);
  expect(result.stdout.equals(readFileSync(new URL('expected/report-html.html', fixtures)))).toBe(
    true,
  );
});

it.each(numericRows)('renders numeric HTML evidence: $eval', (row) => {
  const result = spawnSync(
    process.execPath,
    [bin, 'report', 'report-html-numbers.jsonl', '--eval', row.eval, '--out', '-'],
    { cwd: fixtures, encoding: 'utf8' },
  );
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  for (const fragment of row.fragments) expect(result.stdout).toContain(fragment);
  expect(createHash('sha256').update(result.stdout).digest('hex')).toBe(row.sha256);
});
