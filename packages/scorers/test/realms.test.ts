import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { regex } from '../src/index.js';
import { scoreOf } from './helpers.js';

// In Jest and in Vitest with `vmThreads`, a test file runs in another realm than the package, so a
// `/x/` literal of the test is no `instanceof RegExp` of the package. Each value below comes from
// a new realm.

describe('regex with a pattern from another realm', () => {
  it('scores with it, and leaves the lastIndex of the caller pattern as it was', async () => {
    const pattern = runInNewContext('/a/g') as RegExp;
    expect(pattern instanceof RegExp).toBe(false);
    pattern.lastIndex = 3;

    const scorer = regex({ pattern });

    expect(await scoreOf(scorer, 'a cat')).toMatchObject({ value: 1, pass: true });
    expect(await scoreOf(scorer, 'a cat')).toMatchObject({ value: 1, pass: true });
    expect(await scoreOf(scorer, 'dog')).toMatchObject({ value: 0, pass: false });
    expect(pattern.lastIndex).toBe(3);
  });

  it('keeps the flags of the pattern', async () => {
    const scorer = regex({ pattern: runInNewContext('/CAT/i') as RegExp });

    expect(await scoreOf(scorer, 'a cat')).toMatchObject({ pass: true });
    expect(await scoreOf(scorer, 'a dog')).toMatchObject({ pass: false });
  });

  it('still refuses a value that is no RegExp, also from another realm', () => {
    const options = (value: unknown) => ({ pattern: value as RegExp });

    expect(() => regex(options('a'))).toThrow('regex: pattern must be a RegExp, got "a"');
    expect(() => regex(options(runInNewContext('({ source: "a", flags: "" })')))).toThrow(
      'regex: pattern must be a RegExp, got',
    );
    expect(() => regex(options(undefined))).toThrow(
      'regex: pattern must be a RegExp, got undefined',
    );
  });
});
