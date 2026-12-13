import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runReport } from '../scripts/report-histories.mjs';
import { main } from '../src/cli.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
// A row holds runs in a compact form, which `report-histories.mjs` expands into files.
// `spec/cli.md` describes the file.
const rows = JSON.parse(readFileSync(new URL('report-cases.json', root), 'utf8')) as {
  name: string;
  args: string[];
  runs: unknown[];
  stderr: string[];
  expected: string;
}[];

describe('shared report fixtures', () => {
  it.each(rows)('writes $name', async (row) => {
    const { code, stdout, stderr } = await runReport(row, main);
    expect(code).toBe(0);
    expect(stderr).toBe(row.stderr.map((line) => `${line}\n`).join(''));
    // The process replaces a lone surrogate on its way out, as the generator does.
    expect(stdout.toWellFormed()).toBe(readFileSync(new URL(row.expected, root), 'utf8'));
  });
});
