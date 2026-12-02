import { describe, expect, it } from 'vitest';
import {
  type CaseOutcome,
  passAtK,
  passHatK,
  passRates,
  type Rate,
  rate,
  rateDifference,
  runEval,
  wilson,
} from '../src/index.js';
import { readSpec, scriptedEval } from './helpers.js';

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

interface PassKCase {
  passes: number;
  n: number;
  k: number;
  passAtK: number;
  passHatK: number;
}

const passKFixture = readSpec<{
  cases: PassKCase[];
  oracle: (Omit<PassKCase, 'passHatK'> & { maxError: number })[];
  invalid: { passes: number; n: number; k: number }[];
}>('fixtures/pass-at-k.json');

describe('pass@k and pass^k', () => {
  it.each(passKFixture.cases)('matches the exact shared product for $passes/$n, k=$k', (row) => {
    expect(passAtK(row.passes, row.n, row.k)).toBe(row.passAtK);
    expect(passHatK(row.passes, row.n, row.k)).toBe(row.passHatK);
  });

  it.each(passKFixture.oracle)('matches the exact odds for $passes/$n, k=$k', (row) => {
    expectWithin(passAtK(row.passes, row.n, row.k), row.passAtK, row.maxError);
  });

  it.each(passKFixture.invalid)('rejects invalid counts $passes/$n, k=$k', (row) => {
    expect(() => passAtK(row.passes, row.n, row.k)).toThrow(RangeError);
    expect(() => passHatK(row.passes, row.n, row.k)).toThrow(RangeError);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'rejects non-finite values',
    (value) => {
      expect(() => passAtK(value, 5, 1)).toThrow(RangeError);
      expect(() => passHatK(1, value, 1)).toThrow(RangeError);
      expect(() => passAtK(1, 5, value)).toThrow(RangeError);
    },
  );
});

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

  it.each(readSpec<{ exact: DifferenceCase[] }>('fixtures/rate-difference.json').exact)(
    'gives the same bits as the other implementations for $a.passes/$a.n vs $b.passes/$b.n',
    ({ a, b, difference, low, high }) => {
      // `toEqual` takes the numbers as they are: no tolerance.
      expect(rateDifference(a, b)).toEqual({ difference, low, high });
    },
  );

  it('rejects an empty rate', () => {
    expect(() => rateDifference({ passes: 0, n: 0 }, { passes: 1, n: 2 })).toThrow(RangeError);
  });
});

describe('passRates', () => {
  const result = (outcome: CaseOutcome, passes: number, failures: number) => ({
    outcome,
    passes,
    failures,
  });

  it('counts the passing cases of the cases that passed or failed, and the passing trials of their trials', () => {
    const rates = passRates([result('pass', 2, 0), result('fail', 1, 2), result('pass', 3, 1)]);
    expect(rates).toEqual({ cases: { passes: 2, n: 3 }, trials: { passes: 6, n: 9 } });
  });

  it('leaves out the cases that have no verdict, and their trials', () => {
    const rates = passRates([
      result('pass', 1, 0),
      result('error', 1, 0),
      result('skip', 0, 0),
      result('xfail', 0, 3),
      result('xpass', 2, 0),
    ]);
    expect(rates).toEqual({ cases: { passes: 1, n: 1 }, trials: { passes: 1, n: 1 } });
  });

  it('gives n = 0 when no case has a verdict', () => {
    const none = { cases: { passes: 0, n: 0 }, trials: { passes: 0, n: 0 } };
    expect(passRates([])).toEqual(none);
    expect(passRates([result('skip', 0, 0), result('error', 0, 0)])).toEqual(none);
  });

  it('gives the counts that rate() checks, for cases and for trials', async () => {
    const definition = scriptedEval(
      { a: ['pass', 'pass', 'fail'], b: ['fail', 'fail', 'pass'], c: ['pass', 'pass', 'pass'] },
      {
        trials: 3,
        verdict: 'majority',
        earlyStop: false,
        checks: [
          rate({ name: 'cases' }).atLeast(0),
          rate({ name: 'trials', over: 'trials' }).atLeast(0),
        ],
      },
    );
    const { cases, checks } = await runEval(definition);
    const rates = passRates(cases);
    expect(rates).toEqual({ cases: { passes: 2, n: 3 }, trials: { passes: 6, n: 9 } });
    const [byCases, byTrials] = checks.map(({ data }) => data);
    expect(byCases).toMatchObject(rates.cases);
    expect(byTrials).toMatchObject(rates.trials);
  });
});
