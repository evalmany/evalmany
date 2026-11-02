import type { Scorer } from '@trialkit/core';
import { describeValue, isPlainObject } from '@trialkit/core/util';
import { expectedFrom, pickOutput } from './common.js';

export interface ExactOptions<O, E, X> {
  /** Name of the scorer. Default: `exact`. */
  name?: string;
  /** Compare strings without regard to case. Default: false. */
  ignoreCase?: boolean;
  /** Trim strings before they are compared. Default: false. */
  trim?: boolean;
  /** Picks the field to score. Default: the output itself. */
  output?: (output: O) => unknown;
  /**
   * The expected value: a value, or a function that picks it from the `expected` of the case.
   * Default: the `expected` of the case. A case without `expected`, and a function that returns
   * `undefined`, end the trial in `error`: they are mistakes in the dataset, not wrong answers.
   */
  expected?: X | ((expected: E) => X | undefined);
}

/**
 * Passes when the picked output deep-equals the expected value. Both must be plain JSON values:
 * strings, numbers, booleans, null, arrays and plain objects. `ignoreCase` and `trim` apply to
 * every string at any depth. Any other object throws a TypeError.
 */
export function exact<O = unknown, E = unknown, X = unknown>(
  options: ExactOptions<O, E, X> = {},
): Scorer<unknown, O, E> {
  const { name = 'exact', ignoreCase = false, trim = false, output, expected } = options;
  const fold = (text: string): string => {
    const trimmed = trim ? text.trim() : text;
    return ignoreCase ? trimmed.toLowerCase() : trimmed;
  };
  const wanted = expectedFrom(name, expected, (value) => value);
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const actual = pickOutput(raw, output);
      const want = wanted(evalCase);
      const pass = sameJson(actual, want, fold, name);
      return {
        value: pass ? 1 : 0,
        pass,
        reason: `expected ${describeValue(want)}, got ${describeValue(actual)}`,
      };
    },
  };
}

function sameJson(a: unknown, b: unknown, fold: (text: string) => string, name: string): boolean {
  if (typeof a === 'string' && typeof b === 'string') return fold(a) === fold(b);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => sameJson(item, b[i], fold, name));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key], fold, name))
    );
  }
  assertJson(a, name);
  assertJson(b, name);
  return a === b;
}

function assertJson(value: unknown, name: string): void {
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !isPlainObject(value)
  ) {
    throw new TypeError(
      `${name}: exact compares plain JSON values, got ${Object.prototype.toString.call(value)}`,
    );
  }
}
