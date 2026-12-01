import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { main } from '../src/cli.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const fixture = JSON.parse(readFileSync(new URL('cost-precision.json', root), 'utf8')) as {
  limit: string;
  message: string;
  scenarios: { name: string; paired: boolean }[];
};
it.each(fixture.scenarios)('distinguishes rounded cost operands: $name', async (row) => {
  for (const format of ['text', 'markdown']) {
    let stdout = '';
    let stderr = '';
    const base = fileURLToPath(
      new URL(row.paired ? 'cost-precision-base.jsonl' : '__missing_cost_precision_base__', root),
    );
    const head = fileURLToPath(new URL('cost-precision-head.jsonl', root));
    const args = [
      'compare',
      base,
      head,
      '--max-cost',
      fixture.limit,
      '--format',
      format,
      ...(row.paired ? [] : ['--allow-missing-base']),
    ];
    expect(
      await main(args, {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      }),
    ).toBe(1);
    expect(stdout).toContain(fixture.message);
    expect(stderr).toContain(fixture.message);
  }
});
