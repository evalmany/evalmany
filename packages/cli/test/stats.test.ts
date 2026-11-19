import { rateDifference } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { detectableFall, fallPValue } from '../src/model/stats.js';

/** Independent enumeration of both binomials and every gate decision. */
function power(baseRate: number, headRate: number, n: number): number {
  const probabilities = (p: number) => {
    let coefficient = 1;
    return Array.from({ length: n + 1 }, (_, passes) => {
      if (passes > 0) coefficient *= (n - passes + 1) / passes;
      return coefficient * p ** passes * (1 - p) ** (n - passes);
    });
  };
  const base = probabilities(baseRate);
  const head = probabilities(headRate);
  let sum = 0;
  for (let a = 0; a <= n; a++) {
    for (let b = 0; b <= n; b++) {
      if (rateDifference({ passes: b, n }, { passes: a, n }).high < 0) {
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
    if (fall === null) throw new Error('expected a detectable fall');
    expect(fall).toBeGreaterThan(0.23);
    expect(fall).toBeLessThan(0.29);
    expect(power(0.8, 0.8 - fall, 50)).toBeGreaterThanOrEqual(0.8);
    expect(power(0.8, 0.8 - fall + 0.001, 50)).toBeLessThan(0.8);
    expect(detectableFall({ passes: 1, n: 1 }, { passes: 1, n: 1 })).toBeNull();
  });

  it('uses the one-sided Fisher tail for each case', () => {
    const base = { passes: 3, failures: 0 };
    expect(fallPValue(base, { passes: 0, failures: 3 })).toBeCloseTo(0.05, 12);
    expect(fallPValue(base, { passes: 1, failures: 2 })).toBeCloseTo(0.2, 12);
    expect(fallPValue(base, { passes: 3, failures: 0 })).toBeCloseTo(1, 12);
  });
});
