import { describe, expect, it } from 'vitest';
import { type NumericOptions, numeric, setMatch } from '../src/index.js';
import { readFixture, scoreOf } from './helpers.js';

describe('numeric', () => {
  const relativeCases =
    readFixture<
      (Pick<NumericOptions<unknown, unknown>, 'tolerance' | 'relativeTolerance' | 'scale'> & {
        why: string;
        output: number;
        expected: number;
        value: number;
        pass: boolean;
      })[]
    >('numeric-relative.json');

  it.each(relativeCases)('scores $why', async (row) => {
    const scorer = numeric({
      tolerance: row.tolerance,
      relativeTolerance: row.relativeTolerance,
      scale: row.scale,
    });
    const result = await scoreOf(scorer, row.output, row.expected);
    expect(result.value).toBeCloseTo(row.value, 15);
    expect(result.pass).toBe(row.pass);
    expect(scorer.version).toBe('4');
    if (row.relativeTolerance) expect(result.reason).toContain('relative tolerance');
  });

  it.each([-1, true, '0.2', NaN, Infinity])('rejects relativeTolerance %s', (value) => {
    expect(() => numeric({ relativeTolerance: value as number })).toThrow(
      /relativeTolerance.*got /,
    );
  });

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

  it('reads the number from the output picker, and the expected number as a literal', async () => {
    const scorer = numeric({ output: (output: { total: number }) => output.total, expected: 3 });
    expect((await scoreOf(scorer, { total: 3 })).pass).toBe(true);
    expect((await scoreOf(scorer, { total: 4 })).pass).toBe(false);
  });

  it('reads the expected number from a function of the expected value of the case', async () => {
    const scorer = numeric({ expected: (expected: { limit: number }) => expected.limit });
    expect((await scoreOf(scorer, 5, { limit: 5 })).pass).toBe(true);
    await expect(scoreOf(scorer, 5)).rejects.toThrow('case case-1 has no expected value');
  });

  it('throws for a non-finite number in the output or the expected value', async () => {
    await expect(scoreOf(numeric(), Number.NaN, 1)).rejects.toThrow(TypeError);
    await expect(scoreOf(numeric(), 1, Number.POSITIVE_INFINITY)).rejects.toThrow(TypeError);
  });

  it('throws at creation for a bad tolerance or scale, and names the option and the value', () => {
    expect(() => numeric({ tolerance: -1 })).toThrow(
      new RangeError('numeric: tolerance must be a finite number of 0 or more, got -1'),
    );
    expect(() => numeric({ tolerance: Number.NaN })).toThrow(RangeError);
    expect(() => numeric({ tolerance: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => numeric({ scale: 0 })).toThrow(
      new RangeError("numeric: scale must be 'relative' or a finite number above 0, got 0"),
    );
    expect(() => numeric({ scale: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => numeric({ scale: Number.NaN })).toThrow(RangeError);
    // Small values are valid: a scale of 0.5 is above 0.
    expect(() => numeric({ scale: 0.5, tolerance: 0 })).not.toThrow();
  });

  it('says what it compared, with the tolerance and the difference', async () => {
    expect((await scoreOf(numeric({ tolerance: 0.5 }), 4, 5)).reason).toBe(
      'expected 5 (tolerance 0.5), got 4; off by 1',
    );
  });

  it('throws at creation for an expected number that is not finite', () => {
    expect(() => numeric({ expected: Number.NaN })).toThrow(TypeError);
    expect(() => numeric({ name: 'limit', expected: '3' as never })).toThrow('limit: expected');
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

  it('gives 0 when one side is empty and the other is not, for every metric', async () => {
    // Without a hit, `precision` of an empty output and `recall` of an empty expected value would
    // divide 0 by 0.
    for (const metric of ['f1', 'jaccard', 'precision', 'recall'] as const) {
      const scorer = setMatch({ metric });
      expect(await scoreOf(scorer, [], ['a'])).toMatchObject({ value: 0, pass: false });
      expect(await scoreOf(scorer, ['a'], [])).toMatchObject({ value: 0, pass: false });
    }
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

  it('says what it counted, and none when nothing is missing or extra', async () => {
    expect((await scoreOf(setMatch(), ['b', 'a'], ['a', 'b'])).reason).toBe(
      'f1 1.000; expected 2 items, got 2; missing none; extra none',
    );
    expect((await scoreOf(setMatch(), ['a', 'b', 'x'], ['a', 'b'])).reason).toBe(
      'f1 0.8; expected 2 items, got 3; missing none; extra "x"',
    );
    expect((await scoreOf(setMatch({ metric: 'recall' }), [1], [1, 2.5])).reason).toBe(
      'recall 0.5; expected 2 items, got 1; missing 2.5; extra none',
    );
  });

  it('lists ten items in full, and names how many more there are from the eleventh', async () => {
    const items = (count: number) => Array.from({ length: count }, (_, i) => `m${i}`);
    const quoted = (names: string[]) => names.map((name) => `"${name}"`).join(', ');
    expect((await scoreOf(setMatch(), [], items(10))).reason).toBe(
      `f1 0; expected 10 items, got 0; missing ${quoted(items(10))}; extra none`,
    );
    expect((await scoreOf(setMatch(), [], items(11))).reason).toBe(
      `f1 0; expected 11 items, got 0; missing ${quoted(items(10))}, and 1 more; extra none`,
    );
  });

  it('accepts any iterable but rejects a value that is no iterable, a bare string included', async () => {
    const set = new Set(['a', 'b']);
    expect((await scoreOf(setMatch(), set, ['b', 'a'])).pass).toBe(true);
    expect((await scoreOf(setMatch(), new Set(['a']).values(), ['a'])).pass).toBe(true);
    for (const [value, text] of [
      ['abc', '"abc"'],
      [5, '5'],
      [null, 'null'],
      [undefined, 'undefined'],
      [{}, '{}'],
      [true, 'true'],
    ] as const) {
      await expect(scoreOf(setMatch(), value as never, ['a'])).rejects.toThrow(
        new TypeError(`set-match: output must be an iterable of strings or numbers, got ${text}`),
      );
    }
  });

  it('accepts strings and finite numbers as items, and nothing else', async () => {
    expect((await scoreOf(setMatch(), [1, 'a', -2.5, 0], [0, -2.5, 'a', 1])).pass).toBe(true);
    for (const [item, text] of [
      [null, 'null'],
      [undefined, 'undefined'],
      [{}, '{}'],
      [['a'], '["a"]'],
      [true, 'true'],
      [Number.NaN, 'NaN'],
      [Number.POSITIVE_INFINITY, 'Infinity'],
      [2n, '2n'],
    ] as const) {
      await expect(scoreOf(setMatch(), ['a', item as never], ['a'])).rejects.toThrow(
        new TypeError(`set-match: output items must be strings or finite numbers, got ${text}`),
      );
    }
  });

  it('reads the items from pickers, and the expected items as a literal', async () => {
    const scorer = setMatch({
      output: (output: { tags: string[] }) => output.tags,
      expected: ['a', 'b'],
    });
    expect((await scoreOf(scorer, { tags: ['b', 'a'] })).pass).toBe(true);
    const picked = setMatch({ expected: (expected: { tags: string[] }) => expected.tags });
    expect((await scoreOf(picked, ['a'], { tags: ['a'] })).pass).toBe(true);
  });

  it('can score again with an expected iterable that has one pass only', async () => {
    const scorer = setMatch({ expected: new Set(['a']).values() });
    expect((await scoreOf(scorer, ['a'])).pass).toBe(true);
    expect((await scoreOf(scorer, ['a'])).pass).toBe(true);
  });

  it('throws at creation for a bad metric, a bad threshold or an expected value that is no set', () => {
    expect(() => setMatch({ metric: 'mean' as never })).toThrow(
      new TypeError('set-match: metric must be one of f1, jaccard, precision, recall, got "mean"'),
    );
    // A name of `Object.prototype` is no metric.
    expect(() => setMatch({ metric: 'constructor' as never })).toThrow(TypeError);
    expect(() => setMatch({ metric: 'toString' as never })).toThrow(TypeError);
    expect(() => setMatch({ threshold: 2 })).toThrow(
      new RangeError('set-match: threshold must be from 0 to 1, got 2'),
    );
    expect(() => setMatch({ expected: 'abc' as never })).toThrow(
      new TypeError('set-match: expected must be an iterable of strings or numbers, got "abc"'),
    );
  });

  it('takes a threshold from 0 to 1 and refuses any other', async () => {
    expect(() => setMatch({ threshold: -0.1 })).toThrow(RangeError);
    expect(() => setMatch({ threshold: Number.NaN })).toThrow(RangeError);
    expect(() => setMatch({ threshold: 1.1 })).toThrow(RangeError);
    // At 0 every pair passes, also two sets with nothing in common.
    expect(await scoreOf(setMatch({ threshold: 0 }), ['a'], ['b'])).toMatchObject({
      value: 0,
      pass: true,
    });
    expect(await scoreOf(setMatch({ threshold: 1 }), ['a'], ['a'])).toMatchObject({ pass: true });
    expect(await scoreOf(setMatch({ threshold: 1 }), ['a', 'b'], ['a'])).toMatchObject({
      pass: false,
    });
  });
});
