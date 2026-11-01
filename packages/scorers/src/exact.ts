import type { Scorer } from '@trialkit/core';
import { type PickOptions, pickExpected, pickOutput, show } from './common.js';

export interface ExactOptions<I, O, E, T = O, X = E> extends PickOptions<I, O, E, T, X> {
  /** Name of the scorer. Default: `exact`. */
  name?: string;
  /** Compare strings without regard to case. Default: false. */
  ignoreCase?: boolean;
  /** Trim strings before they are compared. Default: false. */
  trim?: boolean;
}

/**
 * Passes when the picked output deep-equals the expected value. Both must be plain JSON values:
 * strings, numbers, booleans, null, arrays and plain objects. `ignoreCase` and `trim` apply to
 * every string at any depth. Any other object throws a TypeError.
 */
export function exact<I = unknown, O = unknown, E = unknown, T = O, X = E>(
  options: ExactOptions<I, O, E, T, X> = {},
): Scorer<I, O, E> {
  const { name = 'exact', ignoreCase = false, trim = false, output, expected } = options;
  const fold = (text: string): string => {
    const trimmed = trim ? text.trim() : text;
    return ignoreCase ? trimmed.toLowerCase() : trimmed;
  };
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const actual = pickOutput(raw, output);
      const want = pickExpected(evalCase, name, expected);
      const pass = sameJson(actual, want, fold, name);
      return { value: pass ? 1 : 0, pass, reason: `expected ${show(want)}, got ${show(actual)}` };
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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
