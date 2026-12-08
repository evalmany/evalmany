import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { cli } from './helpers.js';

const { rows } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/option-errors.json', import.meta.url), 'utf8'),
) as { rows: { argv: string[]; error: string }[] };

describe('option errors on the shared rows', () => {
  it.each(rows)('$argv', async ({ argv, error }) => {
    const { code, stderr } = await cli(...argv);
    expect(code).toBe(2);
    expect(stderr.split('\n')[0]).toBe(`trialkit: ${error}`);
  });
});
