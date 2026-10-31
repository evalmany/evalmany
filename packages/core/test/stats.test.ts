import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { wilson } from '../src/index.js';

interface WilsonCase {
  passes: number;
  n: number;
  low: number;
  high: number;
}

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/wilson.json', import.meta.url), 'utf8'),
) as { cases: WilsonCase[] };

describe('wilson', () => {
  it.each(fixture.cases)(
    'matches the shared fixture for $passes of $n',
    ({ passes, n, low, high }) => {
      const interval = wilson(passes, n);
      expect(interval.low).toBeCloseTo(low, 12);
      expect(interval.high).toBeCloseTo(high, 12);
    },
  );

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
