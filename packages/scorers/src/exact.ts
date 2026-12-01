import type { Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, isPlainObject, misuseError, trimText } from '@trialkit/core/util';
import { expectedFrom, pickOutput } from './common.js';

export interface ExactOptions<O, E, X> {
  /** Name of the scorer. Default: `exact`. */
  name?: string | undefined;
  /** Compare strings without regard to case. Default: false. */
  ignoreCase?: boolean | undefined;
  /** Trim strings before they are compared. Default: false. */
  trim?: boolean | undefined;
  /** Picks the field to score. Default: the output itself. */
  output?: ((output: O) => unknown) | undefined;
  /**
   * The expected value: a value, or a function that picks it from the `expected` of the case.
   * Default: the `expected` of the case. A case without `expected`, and a function that returns
   * `undefined`, end the trial in `error`: they are mistakes in the dataset, not wrong answers.
   */
  expected?: X | ((expected: E) => X | undefined) | undefined;
}

const OPTIONS = optionNames<ExactOptions<unknown, unknown, unknown>>({
  name: true,
  ignoreCase: true,
  trim: true,
  output: true,
  expected: true,
});

/**
 * Passes when the picked output deep-equals the expected value. Both must be plain JSON values:
 * strings, numbers, booleans, null, arrays and plain objects. `ignoreCase` and `trim` apply to
 * every string value at any depth; object keys compare as written. An invalid expected atom is
 * misuse when comparison reaches it. A non-JSON object still throws a TypeError.
 */
export function exact<O = unknown, E = unknown, X = unknown>(
  options: ExactOptions<O, E, X> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('exact', options, OPTIONS);
  const { name = 'exact', ignoreCase = false, trim = false, output, expected } = options;
  for (const [option, value] of [
    ['ignoreCase', ignoreCase],
    ['trim', trim],
  ] as const) {
    if (typeof value !== 'boolean') {
      throw new TypeError(
        `${name}: ${option} must be a boolean, got ${describeValue(value)}; pass a boolean, not a string or container`,
      );
    }
  }
  const fold = (text: string): string => {
    const trimmed = trim ? trimText(text) : text;
    return ignoreCase ? trimmed.toLowerCase() : trimmed;
  };
  const wanted = expectedFrom(name, expected, (value) => value);
  return {
    name,
    version: '5',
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

interface JsonPair {
  a: unknown;
  b: unknown;
  depth: number;
}

function sameJson(a: unknown, b: unknown, fold: (text: string) => string, name: string): boolean {
  const pending = [{ a, b, depth: 0 }];
  while (pending.length > 0) {
    const pair = pending.pop();
    if (pair !== undefined && !samePair(pair, pending, fold, name)) return false;
  }
  return true;
}

function samePair(
  { a, b, depth }: JsonPair,
  pending: JsonPair[],
  fold: (text: string) => string,
  name: string,
): boolean {
  switch (typeof b) {
    case 'number':
      if (!Number.isFinite(b)) {
        throw misuseError(
          `${name}: expected must be a finite number, got ${describeValue(b)}; use a finite JSON number`,
        );
      }
      break;
    case 'bigint':
    case 'undefined':
    case 'symbol':
    case 'function':
      throw misuseError(
        `${name}: expected must be a plain JSON value, got ${describeValue(b)}; use a JSON value`,
      );
    case 'boolean':
    case 'object':
    case 'string':
      break;
  }
  if (typeof a === 'number' && !Number.isFinite(a)) {
    throw new TypeError(
      `${name}: output must be a finite number, got ${describeValue(a)}; use a finite JSON number`,
    );
  }
  if (typeof a === 'string' && typeof b === 'string') return fold(a) === fold(b);
  if (Array.isArray(a) && Array.isArray(b)) {
    assertDepth(name, depth);
    return enqueueArray(a, b, depth + 1, pending);
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    assertDepth(name, depth);
    return enqueueObject(a, b, depth + 1, pending);
  }
  assertJson(a, name);
  assertJson(b, name);
  return a === b;
}

function enqueueArray(a: unknown[], b: unknown[], depth: number, pending: JsonPair[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = a.length - 1; index >= 0; index--) {
    pending.push({ a: a[index], b: b[index], depth });
  }
  return true;
}

function enqueueObject(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  depth: number,
  pending: JsonPair[],
): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys.toReversed()) {
    if (!Object.hasOwn(b, key)) return false;
    pending.push({ a: a[key], b: b[key], depth });
  }
  return true;
}

function assertDepth(name: string, depth: number): void {
  if (depth >= 500) throw new RangeError(`${name}: exact compares at most 500 levels`);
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
