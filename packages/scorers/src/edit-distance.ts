import type { EvalCase, Scorer } from '@trialkit/core';
import { assertUnit, pickExpected, pickOutput, requireString, show } from './common.js';

export interface EditDistanceOptions<I, O, E> {
  /** Name of the scorer. Default: `edit-distance`. */
  name?: string;
  /** The similarity needed to pass, from 0 to 1. Default: 0.8. */
  threshold?: number;
  /** Compare without regard to case. Default: false. */
  ignoreCase?: boolean;
  /** Picks the string to score. Default: the output itself. */
  output?: (output: O) => string;
  /** Picks the expected string. Default: `evalCase.expected`. `undefined` throws (the case has no expected value). */
  expected?: (evalCase: EvalCase<I, E>) => string | undefined;
}

/**
 * The value is the similarity `1 - levenshtein / longest`, where lengths count code points. Two
 * empty strings have the similarity 1. Strings are not normalized: `é` as one code point and `é`
 * as `e` plus a combining mark are different.
 */
export function editDistance<I = unknown, O = unknown, E = unknown>(
  options: EditDistanceOptions<I, O, E> = {},
): Scorer<I, O, E> {
  const { name = 'edit-distance', threshold = 0.8, ignoreCase = false, output, expected } = options;
  assertUnit(name, 'threshold', threshold);
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const actual = requireString(name, 'output', pickOutput(raw, output));
      const want = requireString(name, 'expected', pickExpected(evalCase, name, expected));
      const a = Array.from(ignoreCase ? actual.toLowerCase() : actual);
      const b = Array.from(ignoreCase ? want.toLowerCase() : want);
      const longest = Math.max(a.length, b.length);
      const distance = levenshtein(a, b);
      const value = longest === 0 ? 1 : 1 - distance / longest;
      return {
        value,
        pass: value >= threshold,
        reason:
          `expected ${show(want)} (similarity at least ${threshold}), got ${show(actual)}; ` +
          `similarity ${value.toFixed(3)}, distance ${distance}`,
      };
    },
  };
}

/** Levenshtein distance over code point arrays, with two rows of memory. */
function levenshtein(a: readonly string[], b: readonly string[]): number {
  // The shorter sequence sets the row length, which bounds the memory.
  const [long, short] = a.length >= b.length ? [a, b] : [b, a];
  let prev = Array.from({ length: short.length + 1 }, (_, j) => j);
  let cur = new Array<number>(short.length + 1).fill(0);
  for (let i = 1; i <= long.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= short.length; j++) {
      const cost = long[i - 1] === short[j - 1] ? 0 : 1;
      cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[short.length] ?? 0;
}
