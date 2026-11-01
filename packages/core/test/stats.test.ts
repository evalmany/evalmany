import { describe, expect, it } from 'vitest';
import { type Rate, rateDifference, wilson } from '../src/index.js';
import { readSpec } from './helpers.js';

/** The shared fixtures say "within <tolerance>". The Python tests use the same absolute tolerance. */
function expectWithin(actual: number, expected: number, tolerance: number): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);
}

interface WilsonCase {
  passes: number;
  n: number;
  low: number;
  high: number;
}

interface DifferenceCase {
  a: Rate;
  b: Rate;
  difference: number;
  low: number;
  high: number;
}

describe('wilson', () => {
  it.each(readSpec<{ cases: WilsonCase[] }>('fixtures/wilson.json').cases)(
    'matches the shared fixture for $passes of $n',
    ({ passes, n, low, high }) => {
      const interval = wilson(passes, n);
      expectWithin(interval.low, low, 1e-12);
      expectWithin(interval.high, high, 1e-12);
    },
  );

  it('contains the observed rate and narrows as n grows', () => {
    for (let n = 1; n <= 200; n++) {
      for (let passes = 0; passes <= n; passes++) {
        const { low, high } = wilson(passes, n);
        expect(low).toBeLessThanOrEqual(passes / n);
        expect(high).toBeGreaterThanOrEqual(passes / n);
        const doubled = wilson(passes * 2, n * 2);
        expect(doubled.high - doubled.low).toBeLessThan(high - low);
      }
    }
  });

  it('gives [0, 1] when there are no trials', () => {
    expect(wilson(0, 0)).toEqual({ low: 0, high: 1 });
  });

  it.each([
    [-1, 5],
    [6, 5],
    [1.5, 5],
    [0, -1],
  ])('rejects passes=%s, n=%s', (passes, n) => {
    expect(() => wilson(passes, n)).toThrow(RangeError);
  });
});

describe('rateDifference', () => {
  it.each(readSpec<{ cases: DifferenceCase[] }>('fixtures/rate-difference.json').cases)(
    'matches Newcombe for $a.passes/$a.n vs $b.passes/$b.n',
    ({ a, b, difference, low, high }) => {
      const result = rateDifference(a, b);
      expectWithin(result.difference, difference, 1e-4);
      expectWithin(result.low, low, 1e-4);
      expectWithin(result.high, high, 1e-4);
    },
  );

  it('rejects an empty rate', () => {
    expect(() => rateDifference({ passes: 0, n: 0 }, { passes: 1, n: 2 })).toThrow(RangeError);
  });
});
