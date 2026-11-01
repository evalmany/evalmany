import { describe, expect, it } from 'vitest';
import { numeric, setMatch } from '../src/index.js';
import { caseOf, scoreCase, scoreOf } from './helpers.js';

describe('numeric', () => {
  it('passes exact equality by default', async () => {
    const scorer = numeric();
    expect(await scoreOf(scorer, 4, 4)).toMatchObject({ value: 1, pass: true });
    expect(await scoreOf(scorer, 4.0001, 4)).toMatchObject({ value: 0, pass: false });
  });

  it('passes within the tolerance, inclusive at the edge', async () => {
    const scorer = numeric({ tolerance: 0.5 });
    expect((await scoreOf(scorer, 10.5, 10)).pass).toBe(true);
    expect((await scoreOf(scorer, 10.6, 10)).pass).toBe(false);
  });

  it('scores a partial value with a scale', async () => {
    const scorer = numeric({ scale: 10 });
    expect(await scoreOf(scorer, 7, 10)).toMatchObject({ value: 0.7, pass: false });
    expect(await scoreOf(scorer, 30, 10)).toMatchObject({ value: 0 });
    expect(await scoreOf(scorer, 10, 10)).toMatchObject({ value: 1, pass: true });
  });

  it('reads the number from the output picker', async () => {
    const scorer = numeric<unknown, { total: number }, unknown>({
      output: (o) => o.total,
      expected: () => 3,
    });
    const result = await scoreCase(scorer, { total: 3 }, caseOf());
    expect(result.pass).toBe(true);
  });

  it('throws for a non-finite number in the output or the expected value', async () => {
    await expect(scoreOf(numeric(), Number.NaN, 1)).rejects.toThrow(TypeError);
    await expect(scoreOf(numeric(), 1, Number.POSITIVE_INFINITY)).rejects.toThrow(TypeError);
  });

  it('throws at creation for a bad tolerance or scale', () => {
    expect(() => numeric({ tolerance: -1 })).toThrow(RangeError);
    expect(() => numeric({ tolerance: Number.NaN })).toThrow(RangeError);
    expect(() => numeric({ scale: 0 })).toThrow(RangeError);
  });
});

describe('setMatch', () => {
  it('gives f1 by default and passes only an exact match at threshold 1', async () => {
    const scorer = setMatch();
    // hits 2, actual 3, expected 2: precision 2/3, recall 1, f1 0.8.
    const partial = await scoreOf(scorer, ['a', 'b', 'x'], ['a', 'b']);
    expect(partial.value).toBeCloseTo(0.8, 10);
    expect(partial.pass).toBe(false);
    expect(await scoreOf(scorer, ['b', 'a'], ['a', 'b'])).toMatchObject({ value: 1, pass: true });
  });

  it('computes precision, recall and jaccard', async () => {
    const actual = ['a', 'b', 'x'];
    const want = ['a', 'b', 'c', 'd'];
    expect((await scoreOf(setMatch({ metric: 'precision' }), actual, want)).value).toBeCloseTo(
      2 / 3,
      10,
    );
    expect((await scoreOf(setMatch({ metric: 'recall' }), actual, want)).value).toBe(0.5);
    // intersection 2, union 5.
    expect((await scoreOf(setMatch({ metric: 'jaccard' }), actual, want)).value).toBeCloseTo(
      0.4,
      10,
    );
  });

  it('passes when the metric reaches the threshold', async () => {
    const scorer = setMatch({ metric: 'recall', threshold: 0.5 });
    expect((await scoreOf(scorer, ['a', 'b', 'x'], ['a', 'b', 'c', 'd'])).pass).toBe(true);
  });

  it('treats two empty sets as a perfect match', async () => {
    expect(await scoreOf(setMatch(), [], [])).toMatchObject({ value: 1, pass: true });
  });

  it('gives 0 when one side is empty and the other is not', async () => {
    expect(await scoreOf(setMatch(), [], ['a'])).toMatchObject({ value: 0, pass: false });
    expect(await scoreOf(setMatch({ metric: 'precision' }), ['a'], [])).toMatchObject({
      value: 0,
    });
  });

  it('counts duplicates once and handles mixed strings and numbers', async () => {
    expect(await scoreOf(setMatch(), [1, 1, 'x'], [1, 'x'])).toMatchObject({ value: 1 });
    expect(await scoreOf(setMatch(), [1], ['1'])).toMatchObject({ value: 0 });
  });

  it('lists missing and extra items in the reason, capped at ten', async () => {
    const extra = Array.from({ length: 12 }, (_, i) => `e${i}`);
    const result = await scoreOf(setMatch(), ['hit', ...extra], ['hit', 'gone']);
    expect(result.reason).toContain('missing "gone"');
    expect(result.reason).toContain('extra "e0", "e1"');
    expect(result.reason).toContain('and 2 more');
    expect(result.reason).not.toContain('"e10"');
  });

  it('accepts any iterable but rejects a bare string', async () => {
    const set = new Set(['a', 'b']);
    expect((await scoreOf(setMatch(), set, ['b', 'a'])).pass).toBe(true);
    await expect(scoreOf(setMatch(), 'abc' as never, ['a'])).rejects.toThrow(TypeError);
  });

  it('throws at creation for a bad metric or threshold', () => {
    expect(() => setMatch({ metric: 'mean' as never })).toThrow(TypeError);
    expect(() => setMatch({ threshold: 2 })).toThrow(RangeError);
  });
});
