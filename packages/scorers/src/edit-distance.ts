import type { Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { assertUnit, checkName, expectedFrom, pickOutput, requireString } from './common.js';
import { lowercase } from './lowercase.js';

/**
 * The longest string, in code points. The work grows with the product of the two lengths and blocks
 * the event loop, so no timer fires meanwhile, `trialTimeoutMs` included. At this length it takes
 * a fraction of a second.
 */
const MAX_LENGTH = 10_000;
export const MAX_EDIT_WORK = 2_000_000;

export interface EditDistanceOptions<O, E> {
  /** Name of the scorer. Default: `edit-distance`. */
  name?: string | undefined;
  /** The similarity needed to pass, from 0 to 1. Default: 0.8. */
  threshold?: number | undefined;
  /** Compare without regard to case. Default: false. */
  ignoreCase?: boolean | undefined;
  /** Picks the string to score. Default: the output itself. */
  output?: ((output: O) => string | undefined) | undefined;
  /**
   * The expected string: a string, or a function that picks it from the `expected` of the case.
   * Default: the `expected` of the case. A case without `expected`, a function that returns
   * `undefined`, and a value that is not a string end the trial in `error`: they are mistakes in
   * the dataset, not wrong answers.
   */
  expected?: string | ((expected: E) => string | undefined) | undefined;
}

const OPTIONS = optionNames<EditDistanceOptions<unknown, unknown>>({
  name: true,
  threshold: true,
  ignoreCase: true,
  output: true,
  expected: true,
});

/**
 * The value is the similarity `1 - levenshtein / longest`, where lengths count code points. Two
 * empty strings have the similarity 1. Strings are not normalized: `é` as one code point and `é`
 * as `e` plus a combining mark are different. A string of more than 10,000 code points throws a
 * RangeError.
 */
export function editDistance<O = unknown, E = unknown>(
  options: EditDistanceOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('editDistance', options, OPTIONS);
  const { name = 'edit-distance', threshold = 0.8, ignoreCase = false, output, expected } = options;
  checkName('editDistance', name);
  if (typeof ignoreCase !== 'boolean') {
    throw new TypeError(
      `${name}: ignoreCase must be a boolean, got ${describeValue(ignoreCase)}; pass a boolean, not a string or container`,
    );
  }
  assertUnit(name, 'threshold', threshold);
  const wanted = expectedFrom(name, expected, (value) => {
    const text = requireString(name, 'expected', value);
    const points = Array.from(ignoreCase ? lowercase(text) : text);
    if (points.length > MAX_LENGTH) {
      throw new RangeError(
        `${name}: expected must have at most ${MAX_LENGTH} code points after lowercasing, got ${points.length}; shorten expected`,
      );
    }
    return { text, points };
  });
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const want = wanted(evalCase);
      const actual = requireString(name, 'output', pickOutput(raw, output));
      const a = Array.from(ignoreCase ? lowercase(actual) : actual);
      const b = want.points;
      const longest = Math.max(a.length, b.length);
      if (longest > MAX_LENGTH) {
        throw new RangeError(
          `${name}: a string can have at most ${MAX_LENGTH} code points, got ${a.length} (output) and ${b.length} (expected)`,
        );
      }
      const distance = levenshtein(a, b);
      const value = editSimilarity(distance, longest);
      const pass = value >= threshold;
      return {
        value,
        pass,
        reason:
          `expected ${describeValue(want.text)} (similarity at least ${threshold}), got ${describeValue(actual)}; ` +
          `similarity ${pass ? value.toFixed(3) : value}, distance ${distance}`,
      };
    },
  };
}

/** Validate and prepare bounded text for the aggregate similarity scorers. */
export function editPoints(name: string, label: string, value: unknown): string[] {
  const text = requireString(name, label, value);
  if (text.length <= MAX_LENGTH * 2) {
    const points = Array.from(text);
    if (points.length <= MAX_LENGTH) {
      if (!text.isWellFormed()) {
        throw new TypeError(`${name}: ${label} must be valid Unicode`);
      }
      return points;
    }
  }
  throw new RangeError(`${name}: ${label} must have at most ${MAX_LENGTH} code points`);
}

export function editSimilarity(distance: number, longest: number): number {
  return longest === 0 ? 1 : 1 - distance / longest;
}

/** Levenshtein distance over code point arrays, with two rows of memory. */
export function levenshtein(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return a.length + b.length;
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
