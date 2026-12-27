import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { main } from '../src/cli.js';

const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/cli/summary-byte-budget.json', import.meta.url),
    'utf8',
  ),
) as {
  limit: number;
  cases: { name: string; character: string; repeat: number; suffix: string; cut: boolean }[];
};
it.each(fixture.cases)('caps workflow summary bytes: $name', async (row) => {
  const dir = mkdtempSync(join(tmpdir(), 'evalmany-summary-'));
  try {
    const input = join(dir, 'comparison.md');
    const output = join(dir, 'summary.md');
    const comparison = row.character.repeat(row.repeat) + row.suffix + '\n';
    writeFileSync(input, comparison);
    expect(
      await main(['_write-summary', input, output], { stdout: () => {}, stderr: () => {} }),
    ).toBe(0);
    const summary = readFileSync(output, 'utf8');
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(fixture.limit);
    expect(summary.endsWith('\n')).toBe(true);
    expect(summary).not.toContain('�');
    expect(readFileSync(input, 'utf8')).toBe(comparison);
    if (row.cut) expect(summary).toContain('Download the comparison artifact');
    else expect(summary).toBe(comparison);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
