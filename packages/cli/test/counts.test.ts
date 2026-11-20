import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { addCounts, safeCount, UnsafeCount } from '../src/model/counts.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/safe-counts.json', import.meta.url), 'utf8'),
) as {
  checks: { value: unknown; safe: boolean }[];
  sums: { what: string; values: number[]; result?: number; error?: string }[];
};

describe('shared count safety', () => {
  it.each(fixture.checks)('checks $value', ({ value, safe }) => {
    expect(safeCount(value)).toBe(safe);
  });

  it.each(fixture.sums)('adds $what: $values', ({ what, values, result, error }) => {
    if (error === undefined) {
      expect(addCounts(what, ...values)).toBe(result);
      return;
    }
    expect(() => addCounts(what, ...values)).toThrow(new UnsafeCount(what, values));
    expect(() => addCounts(what, ...values)).toThrow(error);
  });
});
