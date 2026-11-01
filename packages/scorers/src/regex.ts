import type { Scorer } from '@trialkit/core';
import { pickOutput, requireString, show } from './common.js';

export interface RegexOptions<O> {
  /** Name of the scorer. Default: `regex`. */
  name?: string;
  /** The pattern to find in the output. The scorer copies it; the caller's object is not changed. */
  pattern: RegExp;
  /** Picks the string to search. Default: the output itself. */
  output?: (output: O) => string;
}

/** Passes when the output matches the pattern. The output must be a string. */
export function regex<I = unknown, O = unknown, E = unknown>(
  options: RegexOptions<O>,
): Scorer<I, O, E> {
  const { name = 'regex', pattern: source, output } = options;
  if (!(source instanceof RegExp)) {
    throw new TypeError(`${name}: pattern must be a RegExp, got ${show(source)}`);
  }
  // A copy has its own lastIndex, so a global or sticky pattern keeps its state here.
  const pattern = new RegExp(source);
  return {
    name,
    version: '1',
    score({ output: raw }) {
      const text = requireString(name, 'output', pickOutput(raw, output));
      pattern.lastIndex = 0;
      const matched = pattern.test(text);
      return {
        value: matched ? 1 : 0,
        pass: matched,
        reason: `expected a match for ${String(pattern)}, got ${show(text)}: ${matched ? 'matched' : 'no match'}`,
      };
    },
  };
}
