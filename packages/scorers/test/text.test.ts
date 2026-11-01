import { describe, expect, it } from 'vitest';
import { editDistance, includes, regex } from '../src/index.js';
import { scoreOf } from './helpers.js';

describe('includes', () => {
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

  it('folds case when asked', async () => {
    expect((await scoreOf(includes({ expected: 'HELLO' }), 'hello')).pass).toBe(false);
    expect((await scoreOf(includes({ expected: 'HELLO', ignoreCase: true }), 'hello')).pass).toBe(
      true,
    );
  });

  it('reads the string from the output picker', async () => {
    const scorer = includes({ expected: 'ok', output: (output: { text: string }) => output.text });
    expect((await scoreOf(scorer, { text: 'ok!' })).pass).toBe(true);
  });

  it('throws when the output is not a string', async () => {
    await expect(scoreOf(includes({ expected: 'x' }), 42 as never)).rejects.toThrow(TypeError);
  });

  it('throws at creation for a bad mode or an empty list', async () => {
    expect(() => includes({ mode: 'some' as never })).toThrow(TypeError);
    expect(() => includes({ expected: [] })).toThrow(TypeError);
  });

  // An empty string is in every text, so it would pass whatever the output is.
  it('rejects an empty string as a needle, in the option and in the expected value', async () => {
    expect(() => includes({ expected: '' })).toThrow('non-empty');
    expect(() => includes({ expected: ['a', ''] })).toThrow(TypeError);
    await expect(scoreOf(includes(), 'anything', '')).rejects.toThrow('non-empty');
    await expect(scoreOf(includes(), 'anything', ['a', ''])).rejects.toThrow(TypeError);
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
    expect((await scoreOf(regex({ pattern }), 'ab')).pass).toBe(true);
  });

  it('reads the string from the output picker', async () => {
    const scorer = regex({ pattern: /ok/, output: (output: { body: string }) => output.body });
    expect((await scoreOf(scorer, { body: 'ok' })).pass).toBe(true);
  });

  it('throws when the pattern is not a RegExp', () => {
    expect(() => regex({ pattern: 'ok' as never })).toThrow(TypeError);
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

  it('folds case when asked', async () => {
    expect((await scoreOf(editDistance(), 'ABC', 'abc')).value).toBeCloseTo(0, 10);
    expect((await scoreOf(editDistance({ ignoreCase: true }), 'ABC', 'abc')).value).toBe(1);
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

  it('throws at creation for a threshold outside 0 to 1', () => {
    expect(() => editDistance({ threshold: 1.5 })).toThrow(RangeError);
    expect(() => editDistance({ threshold: Number.NaN })).toThrow(RangeError);
  });

  // The loop is synchronous, so a long pair of strings blocks every timer, `trialTimeoutMs` too.
  // Against an empty string the loop does no work, so these cases are fast.
  it('accepts 10,000 code points and throws for more, counting astral characters once', async () => {
    const limit = (text: string) => scoreOf(editDistance(), text, '');
    expect(await limit('a'.repeat(10_000))).toMatchObject({ value: 0 });
    expect(await limit('😀'.repeat(10_000))).toMatchObject({ value: 0 });
    await expect(limit('a'.repeat(10_001))).rejects.toThrow(RangeError);
    await expect(limit('😀'.repeat(10_001))).rejects.toThrow('10000 code points');
    await expect(scoreOf(editDistance(), '', 'a'.repeat(10_001))).rejects.toThrow(RangeError);
  });
});
