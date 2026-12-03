import { describe, expect, it } from 'vitest';
import { editDistance, includes, regex } from '../src/index.js';
import { scoreOf } from './helpers.js';

describe('includes', () => {
  it('owns fixed needles and rejects sparse lists', async () => {
    for (const mode of ['all', 'any'] as const) {
      const needles = ['pass'];
      const scorer = includes({ expected: needles, mode });
      needles[0] = '';
      needles.push('wrong');
      expect((await scoreOf(scorer, 'wrong')).pass).toBe(false);
      expect((await scoreOf(scorer, 'pass')).pass).toBe(true);
    }
    expect(() => includes({ expected: new Array<string>(1) })).toThrow('non-empty');
    await expect(scoreOf(includes(), 'wrong', new Array<string>(1))).rejects.toThrow('non-empty');
  });

  it('scores the fraction of strings found in mode all', async () => {
    const scorer = includes({ expected: ['red', 'blue', 'green', 'gold'] });
    const result = await scoreOf(scorer, 'a red and a blue ball');
    expect(result.value).toBe(0.5);
    expect(result.pass).toBe(false);
    expect(result.reason).toContain('found ["red","blue"]');
    expect(await scoreOf(scorer, 'red blue green gold')).toMatchObject({ value: 1, pass: true });
  });

  it('passes in mode any when one string is found', async () => {
    const scorer = includes({ expected: ['cat', 'dog'], mode: 'any' });
    expect(await scoreOf(scorer, 'a dog')).toMatchObject({ value: 1, pass: true });
    expect(await scoreOf(scorer, 'a fish')).toMatchObject({ value: 0, pass: false });
  });

  it('uses the expected value from the case when none is given', async () => {
    const scorer = includes();
    expect(await scoreOf(scorer, 'hello world', 'world')).toMatchObject({ pass: true });
    expect(await scoreOf(scorer, 'hello', ['hello', 'x'])).toMatchObject({ value: 0.5 });
  });

  it('picks the strings from the expected value of the case with a function', async () => {
    const scorer = includes({ expected: (expected: { keywords: string[] }) => expected.keywords });
    expect(await scoreOf(scorer, 'a b', { keywords: ['a', 'b'] })).toMatchObject({ pass: true });
    expect(await scoreOf(scorer, 'a', { keywords: ['a', 'b'] })).toMatchObject({ value: 0.5 });
    await expect(scoreOf(scorer, 'a')).rejects.toThrow('includes: case case-1 has no expected');
  });

  it('folds case in the text and in the strings when asked', async () => {
    expect((await scoreOf(includes({ expected: 'hello' }), 'HELLO WORLD')).pass).toBe(false);
    expect(
      (await scoreOf(includes({ expected: 'hello', ignoreCase: true }), 'HELLO WORLD')).pass,
    ).toBe(true);
    expect((await scoreOf(includes({ expected: 'HELLO' }), 'hello')).pass).toBe(false);
    expect((await scoreOf(includes({ expected: 'HELLO', ignoreCase: true }), 'hello')).pass).toBe(
      true,
    );
  });

  it('reads the string from the output picker', async () => {
    const scorer = includes({ expected: 'ok', output: (output: { text: string }) => output.text });
    expect((await scoreOf(scorer, { text: 'ok!' })).pass).toBe(true);
  });

  it('throws a TypeError that names the scorer when the output is not a string', async () => {
    await expect(scoreOf(includes({ expected: 'x' }), 42 as never)).rejects.toThrow(
      new TypeError('includes: output must be a string, got 42'),
    );
  });

  it('says what it looked for, in the words of its mode', async () => {
    expect(
      (await scoreOf(includes({ expected: ['red', 'blue'] }), 'a red and a blue ball')).reason,
    ).toBe('expected all of ["red","blue"] in "a red and a blue ball"; found ["red","blue"]');
    expect(
      (await scoreOf(includes({ expected: ['cat', 'dog'], mode: 'any' }), 'a fish')).reason,
    ).toBe('expected any of ["cat","dog"] in "a fish"; found []');
  });

  it('throws at creation for a bad mode or an empty list', async () => {
    expect(() => includes({ mode: 'some' as never })).toThrow(
      new TypeError('includes: mode must be "all" or "any", got "some"'),
    );
    expect(() => includes({ expected: [] })).toThrow(
      new TypeError(
        'includes: expected must be a non-empty string or a non-empty array of non-empty strings, got []',
      ),
    );
  });

  // An empty string is in every text, so it would pass whatever the output is. A number would be
  // turned into text by `includes`, so it is refused too.
  it('rejects an empty string or a non-string as a needle, in the option and in the expected value', async () => {
    expect(() => includes({ expected: '' })).toThrow('non-empty');
    expect(() => includes({ expected: ['a', ''] })).toThrow(TypeError);
    expect(() => includes({ expected: ['a', 5 as never] })).toThrow(TypeError);
    expect(() => includes({ expected: 5 as never })).toThrow(
      new TypeError(
        'includes: expected must be a non-empty string or a non-empty array of non-empty strings, got 5',
      ),
    );
    await expect(scoreOf(includes(), 'anything', '')).rejects.toThrow('non-empty');
    await expect(scoreOf(includes(), 'anything', ['a', ''])).rejects.toThrow(TypeError);
    await expect(scoreOf(includes(), 'a5', ['a', 5] as never)).rejects.toThrow(TypeError);
    const picked = includes({ expected: (expected: { word: string }) => expected.word });
    await expect(scoreOf(picked, 'anything', { word: '' })).rejects.toThrow(TypeError);
  });

  it('throws when the case has no expected value', async () => {
    await expect(scoreOf(includes(), 'x')).rejects.toThrow(
      'includes: case case-1 has no expected value',
    );
  });
});

describe('regex', () => {
  it('passes when the pattern matches and fails when it does not', async () => {
    const scorer = regex({ pattern: /^\d{3}$/ });
    expect(await scoreOf(scorer, '123')).toMatchObject({ value: 1, pass: true });
    expect(await scoreOf(scorer, '1234')).toMatchObject({ value: 0, pass: false });
  });

  it('gives the same answer on repeated calls with a global pattern', async () => {
    const pattern = /ab/g;
    const scorer = regex({ pattern });
    for (let i = 0; i < 3; i++) {
      expect((await scoreOf(scorer, 'xabx')).pass).toBe(true);
    }
    expect(pattern.lastIndex).toBe(0);
  });

  it('does not depend on a stale lastIndex from the caller', async () => {
    const pattern = /ab/y;
    pattern.lastIndex = 5;
    const scorer = regex({ pattern });
    expect((await scoreOf(scorer, 'ab')).pass).toBe(true);
    expect((await scoreOf(scorer, 'xab')).pass).toBe(false);
  });

  it('reads the string from the output picker', async () => {
    const scorer = regex({ pattern: /ok/, output: (output: { body: string }) => output.body });
    expect((await scoreOf(scorer, { body: 'ok' })).pass).toBe(true);
  });

  it('throws when the pattern is not a RegExp', () => {
    expect(() => regex({ pattern: 'ok' as never })).toThrow(
      new TypeError('regex: pattern must be a RegExp, got "ok"'),
    );
  });

  it('throws a TypeError that names the scorer when the output is not a string', async () => {
    await expect(scoreOf(regex({ pattern: /x/ }), 5 as never)).rejects.toThrow(
      new TypeError('regex: output must be a string, got 5'),
    );
  });

  it('says what it looked for, and whether it found it', async () => {
    const scorer = regex({ pattern: /^\d{3}$/ });
    expect((await scoreOf(scorer, '123')).reason).toBe(
      'expected a match for /^\\d{3}$/, got "123": matched',
    );
    expect((await scoreOf(scorer, 'abc')).reason).toBe(
      'expected a match for /^\\d{3}$/, got "abc": no match',
    );
  });
});

describe('editDistance', () => {
  it('scores similarity as 1 minus the distance over the longer length', async () => {
    const scorer = editDistance({ threshold: 0.5 });
    // kitten -> sitting: distance 3, longest 7.
    const result = await scoreOf(scorer, 'kitten', 'sitting');
    expect(result.value).toBeCloseTo(1 - 3 / 7, 10);
    expect(result.pass).toBe(true);
    expect(await scoreOf(editDistance({ threshold: 0.9 }), 'kitten', 'sitting')).toMatchObject({
      pass: false,
    });
  });

  it('gives 1 for two empty strings and 0 for an empty against text', async () => {
    expect(await scoreOf(editDistance(), '', '')).toMatchObject({ value: 1, pass: true });
    expect(await scoreOf(editDistance(), '', 'abc')).toMatchObject({ value: 0, pass: false });
  });

  it('counts code points, so an astral character is one edit', async () => {
    // One emoji replaced by another: one substitution over a length of two.
    expect((await scoreOf(editDistance({ threshold: 0.5 }), 'a😀', 'a😃')).value).toBe(0.5);
    // Same text with a different code unit layout: no edits.
    expect((await scoreOf(editDistance(), '😀', '😀')).value).toBe(1);
  });

  it('handles unicode letters', async () => {
    expect((await scoreOf(editDistance(), 'naïve', 'naive')).value).toBeCloseTo(0.8, 10);
  });

  it('folds case on both strings when asked, and on neither by default', async () => {
    expect((await scoreOf(editDistance(), 'ABC', 'abc')).value).toBeCloseTo(0, 10);
    expect((await scoreOf(editDistance(), 'abc', 'ABC')).value).toBeCloseTo(0, 10);
    expect((await scoreOf(editDistance({ ignoreCase: true }), 'ABC', 'abc')).value).toBe(1);
    expect((await scoreOf(editDistance({ ignoreCase: true }), 'abc', 'ABC')).value).toBe(1);
  });

  it('throws a TypeError that names the scorer when a string is missing', async () => {
    await expect(scoreOf(editDistance(), 5 as never, 'a')).rejects.toThrow(
      new TypeError('edit-distance: output must be a string, got 5'),
    );
    await expect(scoreOf(editDistance(), 'a', 5 as never)).rejects.toThrow(
      new TypeError('edit-distance: expected must be a string, got 5'),
    );
  });

  it('reads the strings from pickers, and the expected string as a literal', async () => {
    const scorer = editDistance({
      output: (output: { text: string }) => output.text,
      expected: 'kitten',
    });
    expect((await scoreOf(scorer, { text: 'kitten' })).value).toBe(1);
    const picked = editDistance({ expected: (expected: { text: string }) => expected.text });
    expect((await scoreOf(picked, 'sitting', { text: 'sitting' })).value).toBe(1);
    expect(() => editDistance({ expected: 7 as never })).toThrow(TypeError);
  });

  it('passes at a similarity of 0.8 by default, and not below it', async () => {
    // Two edits in ten code points are a similarity of 0.8, which is the default threshold.
    expect(await scoreOf(editDistance(), 'abcdefghij', 'abcdefghxy')).toMatchObject({
      value: 0.8,
      pass: true,
    });
    expect(await scoreOf(editDistance(), 'abcdefghij', 'abcdefgxyz')).toMatchObject({
      value: 0.7,
      pass: false,
    });
  });

  it('passes when the similarity equals the threshold, and fails below it', async () => {
    // One edit in two code points is a similarity of exactly 0.5.
    expect(await scoreOf(editDistance({ threshold: 0.5 }), 'ab', 'ax')).toMatchObject({
      value: 0.5,
      pass: true,
    });
    expect(await scoreOf(editDistance({ threshold: 0.51 }), 'ab', 'ax')).toMatchObject({
      value: 0.5,
      pass: false,
    });
  });

  it('accepts a threshold from 0 to 1, and refuses any other', async () => {
    // At 0 every pair passes, also two strings with nothing in common.
    expect(await scoreOf(editDistance({ threshold: 0 }), 'abc', 'xyz')).toMatchObject({
      value: 0,
      pass: true,
    });
    expect(await scoreOf(editDistance({ threshold: 1 }), 'abc', 'abd')).toMatchObject({
      pass: false,
    });
    expect(await scoreOf(editDistance({ threshold: 1 }), 'abc', 'abc')).toMatchObject({
      pass: true,
    });
    expect(() => editDistance({ threshold: -0.1 })).toThrow(
      new RangeError('edit-distance: threshold must be from 0 to 1, got -0.1'),
    );
    expect(() => editDistance({ name: 'mine', threshold: 1.5 })).toThrow(
      new RangeError('mine: threshold must be from 0 to 1, got 1.5'),
    );
    expect(() => editDistance({ threshold: Number.NaN })).toThrow(RangeError);
  });

  it('says what it compared, and the passing similarity with three decimals', async () => {
    const result = await scoreOf(editDistance({ threshold: 0.5 }), 'kitten', 'sitting');
    expect(result.reason).toBe(
      'expected "sitting" (similarity at least 0.5), got "kitten"; similarity 0.571, distance 3',
    );
  });

  // The classic pairs of the Levenshtein distance. Each needs an insertion or a deletion, and
  // the result does not depend on which string comes first.
  it.each([
    ['abc', 'abcd', 1],
    ['abc', 'bcd', 2],
    ['flaw', 'lawn', 2],
    ['sunday', 'saturday', 3],
    ['intention', 'execution', 5],
    ['', 'abc', 3],
  ] as const)('counts the edits between %j and %j as %i', async (a, b, distance) => {
    const longest = Math.max(a.length, b.length);
    expect((await scoreOf(editDistance({ threshold: 0 }), a, b)).value).toBe(
      1 - distance / longest,
    );
    expect((await scoreOf(editDistance({ threshold: 0 }), b, a)).value).toBe(
      1 - distance / longest,
    );
  });

  // The loop is synchronous, so a long pair of strings blocks every timer, `trialTimeoutMs` too.
  // Against an empty string the loop does no work, so these cases are fast.
  it('accepts 10,000 code points and throws for more, counting astral characters once', async () => {
    const limit = (text: string) => scoreOf(editDistance(), text, '');
    expect(await limit('a'.repeat(10_000))).toMatchObject({ value: 0 });
    expect(await limit('😀'.repeat(10_000))).toMatchObject({ value: 0 });
    await expect(limit('a'.repeat(10_001))).rejects.toThrow(RangeError);
    await expect(limit('😀'.repeat(10_001))).rejects.toThrow('10000 code points');
    await expect(scoreOf(editDistance(), '', 'a'.repeat(10_001))).rejects.toThrow(
      new TypeError(
        'edit-distance: expected must have at most 10000 code points after lowercasing, got 10001; shorten expected',
      ),
    );
  });
});
