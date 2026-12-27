import type { Scorer } from '@evalmany/core';
import { optionNames, rejectUnknownKeys } from '@evalmany/core/internal';
import { describeValue } from '@evalmany/core/util';
import { checkName, pickOutput, requireString } from './common.js';

export interface RegexOptions<O> {
  /** Name of the scorer. Default: `regex`. */
  name?: string | undefined;
  /** The pattern to find in the output. The scorer copies it; the caller's object is not changed. */
  pattern: RegExp;
  /** Picks the string to search. Default: the output itself. */
  output?: ((output: O) => string | undefined) | undefined;
}

const OPTIONS = optionNames<RegexOptions<unknown>>({ name: true, pattern: true, output: true });

/** Passes when the output matches the pattern. The output must be a string. */
export function regex<O = unknown>(options: RegexOptions<O>): Scorer<unknown, O, unknown> {
  rejectUnknownKeys('regex', options, OPTIONS);
  const { name = 'regex', pattern: source, output } = options;
  checkName('regex', name);
  // The brand, not `instanceof`: a RegExp from another realm (Jest, Vitest `vmThreads`) is no
  // instance of this realm's `RegExp`, and `new RegExp` copies it all the same.
  if (Object.prototype.toString.call(source) !== '[object RegExp]') {
    throw new TypeError(`${name}: pattern must be a RegExp, got ${describeValue(source)}`);
  }
  // Copy the pattern so scoring cannot change the caller's `lastIndex`.
  const pattern = new RegExp(source);
  return {
    name,
    version: '1',
    score({ output: raw }) {
      const text = requireString(name, 'output', pickOutput(raw, output));
      // Reset the copy before each score so repeated calls give the same result.
      pattern.lastIndex = 0;
      const matched = pattern.test(text);
      return {
        value: matched ? 1 : 0,
        pass: matched,
        reason: `expected a match for ${String(pattern)}, got ${describeValue(text)}: ${matched ? 'matched' : 'no match'}`,
      };
    },
  };
}
