import { describe, expect, it } from 'vitest';
import { addCounts, inContext, sumCounts, UnsafeCount } from '../src/model/counts.js';
import { caseInterval, pairwiseSummary } from '../src/model/pairwise.js';
import { comparePassK, summarizePassK } from '../src/rates.js';
import type { CaseRecord, HistoryRun, PairwiseCase, RunPolicy } from '../src/read/types.js';

const MAX = Number.MAX_SAFE_INTEGER;
const HALF = 2 ** 52;

describe('sumCounts', () => {
  it('adds the counts of the items, and an empty list is 0', () => {
    expect(sumCounts('x', [{ n: 1 }, { n: 2 }, { n: 3 }], ({ n }) => n)).toBe(6);
    expect(sumCounts('x', [], (n: number) => n)).toBe(0);
    expect(sumCounts('x', [MAX - 1, 1], (n) => n)).toBe(MAX);
  });

  it('names the total so far and the count that crossed the limit, not every count', () => {
    const items = [MAX - 1, 1, 1, 1];
    expect(() => sumCounts('x', items, (n) => n)).toThrow(new UnsafeCount('x', [MAX, 1]));
    expect(() => sumCounts('x', items, (n) => n)).toThrow(
      'x exceeds 2^53 - 1: 9007199254740991 + 1',
    );
  });
});

describe('inContext', () => {
  const overflow = () => addCounts('x', MAX, 1);

  it('gives an error that has no context the context', () => {
    expect.assertions(2);
    try {
      inContext('run r1', overflow);
    } catch (error) {
      expect(error).toBeInstanceOf(UnsafeCount);
      expect((error as UnsafeCount).context).toBe('run r1');
    }
  });

  it('keeps the context that an inner call gave, and returns the value of the work', () => {
    expect.assertions(2);
    try {
      inContext('series', () => inContext('run r1', overflow));
    } catch (error) {
      expect((error as UnsafeCount).context).toBe('run r1');
    }
    expect(inContext('run r1', () => addCounts('x', 1, 2))).toBe(3);
  });

  it('passes on an error that is no count error as it is', () => {
    const failure = new RangeError('another');
    expect(() =>
      inContext('run r1', () => {
        throw failure;
      }),
    ).toThrow(failure);
  });
});

describe('pairwise counts', () => {
  const counts = {
    candidate: 0,
    baseline: 0,
    tie: 0,
    orderFlips: 0,
    orderReported: 0,
    agreedNotWorse: 0,
  };
  const item = (caseId: string, over: Partial<PairwiseCase>): PairwiseCase => ({
    caseId,
    ...counts,
    ...over,
  });

  it.each(Object.keys(counts))('adds %s over the cases of a scorer', (field) => {
    const cases = [item('a', { [field]: MAX }), item('b', { [field]: 1 })];
    expect(() => pairwiseSummary('tone', '1', cases)).toThrow(
      new UnsafeCount(`${field} of scorer "tone@1"`, [MAX, 1]),
    );
  });

  it('adds the verdicts of one case', () => {
    const cases = [item('a', { candidate: HALF, baseline: HALF })];
    expect(() => pairwiseSummary('tone', '1', cases)).toThrow(
      'verdicts of case "a" exceeds 2^53 - 1: 4503599627370496 + 4503599627370496 + 0',
    );
  });

  it('adds the verdicts of the cases of a scorer', () => {
    const cases = [item('a', { candidate: HALF }), item('b', { baseline: HALF })];
    expect(() => pairwiseSummary('tone', '1', cases)).toThrow(
      'verdicts of scorer "tone@1" exceeds 2^53 - 1: 4503599627370496 + 4503599627370496',
    );
  });

  it('adds the counted verdicts of an interval', () => {
    expect(() =>
      caseInterval([
        { value: 0, n: MAX },
        { value: 0, n: 1 },
      ]),
    ).toThrow('counted verdicts exceeds 2^53 - 1: 9007199254740991 + 1');
  });

  it('adds the verdicts up to 2^53 - 1', () => {
    const cases = [item('a', { candidate: HALF }), item('b', { baseline: HALF - 1 })];
    expect(pairwiseSummary('tone', '1', cases)).toMatchObject({ candidate: HALF, n: MAX });
  });
});

describe('counted trials of a case', () => {
  const policy: RunPolicy = { trials: 1, verdict: 'all', earlyStop: false, errorRetries: 0 };
  const unsafe: CaseRecord = {
    caseId: 'a',
    outcome: 'pass',
    passes: MAX,
    failures: 1,
    errors: 0,
    tags: [],
  };
  const message = 'counted trials of case "a" exceeds 2^53 - 1: 9007199254740991 + 1';

  it('are added exactly for pass@k of a run', () => {
    const run = { policy, cases: [unsafe] } as unknown as HistoryRun;
    expect(() => summarizePassK(run, 1)).toThrow(message);
  });

  it('are added exactly for the pass@k comparison of two runs', () => {
    const fine = { ...unsafe, passes: 1 };
    expect(() => comparePassK([{ base: unsafe, head: fine }], policy, policy, 1)).toThrow(message);
    expect(() => comparePassK([{ base: fine, head: unsafe }], policy, policy, 1)).toThrow(message);
  });
});
