import { describe, expect, it } from 'vitest';
import { firstCodePoints } from '../src/util.js';

describe('firstCodePoints', () => {
  it.each([
    ['text within the limit', 'abc', 3, 'abc', ''],
    ['text above the limit', 'abcd', 3, 'abc', 'd'],
    ['an empty limit', 'abc', 0, '', 'abc'],
    ['a pair that ends at the limit', 'a😀b', 2, 'a😀', 'b'],
    ['a pair that the limit does not split', '😀😀', 1, '😀', '😀'],
    ['a lone high surrogate as one code point', 'a\ud83db', 2, 'a\ud83d', 'b'],
  ])('splits %s', (_name, text, limit, start, rest) => {
    expect(firstCodePoints(text, limit)).toEqual({ text: start, rest });
  });
});
