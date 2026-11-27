import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fallPValue } from '../src/model/stats.js';

const fisherFixtures = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/fisher-tail.json', import.meta.url), 'utf8'),
) as {
  name: string;
  base: { passes: number; failures: number };
  head: { passes: number; failures: number };
  pValue?: number;
  error?: string;
}[];

describe('comparison statistics', () => {
  it.each(fisherFixtures)(
    'matches the shared Fisher tail: $name',
    ({ base, head, pValue, error }) => {
      if (error !== undefined) {
        expect(() => fallPValue(base, head)).toThrow(error);
      } else {
        expect(fallPValue(base, head)).toBe(pValue);
      }
    },
  );

  it('uses the one-sided Fisher tail for each case', () => {
    const base = { passes: 3, failures: 0 };
    expect(fallPValue(base, { passes: 0, failures: 3 })).toBeCloseTo(0.05, 12);
    expect(fallPValue(base, { passes: 1, failures: 2 })).toBeCloseTo(0.2, 12);
    expect(fallPValue(base, { passes: 3, failures: 0 })).toBeCloseTo(1, 12);
  });
});
