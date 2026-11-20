import { readFileSync } from 'node:fs';
import { rateDifference } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { detectableFall, fallPValue } from '../src/model/stats.js';

const fisherFixtures = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/fisher-tail.json', import.meta.url), 'utf8'),
) as {
  name: string;
  base: { passes: number; failures: number };
  head: { passes: number; failures: number };
  pValue?: number;
  error?: string;
}[];

const fallFixtures = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/detectable-fall.json', import.meta.url), 'utf8'),
) as {
  name: string;
  base: { passes: number; n: number };
  head: { passes: number; n: number };
  result: number | null | 'too many trials to compute';
}[];

/** Independent enumeration of both binomials and every gate decision. */
function power(baseRate: number, headRate: number, baseN: number, headN = baseN): number {
  const probabilities = (p: number, n: number) => {
    let coefficient = 1;
    return Array.from({ length: n + 1 }, (_, passes) => {
      if (passes > 0) coefficient *= (n - passes + 1) / passes;
      return coefficient * p ** passes * (1 - p) ** (n - passes);
    });
  };
  const base = probabilities(baseRate, baseN);
  const head = probabilities(headRate, headN);
  let sum = 0;
  for (let a = 0; a <= baseN; a++) {
    for (let b = 0; b <= headN; b++) {
      if (rateDifference({ passes: b, n: headN }, { passes: a, n: baseN }).high < 0) {
        sum += (base[a] ?? 0) * (head[b] ?? 0);
      }
    }
  }
  return sum;
}

describe('comparison statistics', () => {
  it('finds the 80% detectable fall by the actual interval rule', () => {
    const fall = detectableFall({ passes: 40, n: 50 }, { passes: 40, n: 50 });
    expect(fall).not.toBeNull();
    if (typeof fall !== 'number') throw new Error('expected a detectable fall');
    expect(fall).toBeGreaterThan(0.23);
    expect(fall).toBeLessThan(0.29);
    expect(power(0.8, 0.8 - fall, 50)).toBeGreaterThanOrEqual(0.8);
    expect(power(0.8, 0.8 - fall + 0.001, 50)).toBeLessThan(0.8);
    expect(detectableFall({ passes: 1, n: 1 }, { passes: 1, n: 1 })).toBeNull();
  });

  it('finds the 80% fall for unequal trial counts', () => {
    const fall = detectableFall({ passes: 40, n: 50 }, { passes: 48, n: 80 });
    if (typeof fall !== 'number') throw new Error('expected a detectable fall');
    expect(power(0.8, 0.8 - fall, 50, 80)).toBeGreaterThanOrEqual(0.8);
    expect(power(0.8, 0.8 - fall + 0.001, 50, 80)).toBeLessThan(0.8);
  });

  it.each(fallFixtures)('bounds the detectable fall: $name', ({ base, head, result }) => {
    expect(detectableFall(base, head)).toBe(result);
  });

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
