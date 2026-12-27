import { isInfrastructureError, type Scorer, type ScoreValue } from '@evalmany/core';
import { optionNames, rejectUnknownKeys } from '@evalmany/core/internal';
import {
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
  trimText,
} from '@evalmany/core/util';
import { checkName, expectedFrom, isArrayLength, pickOutput } from './common.js';
import { lowercase } from './lowercase.js';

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
 * every string value at any depth; object keys compare as written. The reference root and each
 * reached member are checked before the corresponding output. An invalid reference is misuse.
 */
export function exact<O = unknown, E = unknown, X = unknown>(
  options: ExactOptions<O, E, X> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('exact', options, OPTIONS);
  const { name = 'exact', ignoreCase = false, trim = false, output, expected } = options;
  checkName('exact', name);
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
    return ignoreCase ? lowercase(trimmed) : trimmed;
  };
  const wanted = expectedFrom(name, expected, (value) => value);
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      return compareJson(wanted(evalCase), raw, output, fold, name);
    },
  };
}

type Members = string[] | number;
type Member = string | number;
type Container = Record<Member, unknown>;

interface Cursor {
  want: Container;
  actual: Container;
  members: Members;
  next: number;
}

function count(members: Members): number {
  return typeof members === 'number' ? members : members.length;
}

function nextCursor(stack: Cursor[]): Cursor | undefined {
  for (;;) {
    const cursor = stack.at(-1);
    if (cursor === undefined || cursor.next < count(cursor.members)) return cursor;
    stack.pop();
  }
}

function nextKey(cursor: Cursor): Member {
  const index = cursor.next++;
  return typeof cursor.members === 'number' ? index : (cursor.members[index] as string);
}

function compareJson<O>(
  root: unknown,
  raw: O,
  output: ((value: O) => unknown) | undefined,
  fold: (text: string) => string,
  name: string,
): ScoreValue {
  const stack: Cursor[] = [];
  let cursor: Cursor | undefined;
  let key: Member = 0;
  for (;;) {
    let want: unknown;
    let wanted: Members | undefined;
    try {
      want = cursor === undefined ? root : referenceMember(cursor.want, key, name);
      wanted = membersOf(want, name, 'expected');
    } catch (error) {
      if (isInfrastructureError(error)) throw error;
      throw misuseError(errorMessage(error), { cause: error });
    }
    checkReferenceDepth(wanted, stack.length, name);
    const actual = cursor === undefined ? pickOutput(raw, output) : cursor.actual[key];
    const comparison = compareNode(want, wanted, actual, stack, fold, name);
    if (comparison !== undefined) return comparison;

    cursor = nextCursor(stack);
    if (cursor === undefined) return { value: 1, pass: true, reason: 'expected and output match' };
    key = nextKey(cursor);
  }
}

function checkReferenceDepth(members: Members | undefined, depth: number, name: string): void {
  if (members !== undefined && depth >= 500) {
    throw misuseError(`${name}: exact compares at most 500 levels`);
  }
}

function compareNode(
  want: unknown,
  wanted: Members | undefined,
  actual: unknown,
  stack: Cursor[],
  fold: (text: string) => string,
  name: string,
): ScoreValue | undefined {
  const received = membersOf(actual, name, 'output');
  if (wanted === undefined && received === undefined) {
    const pass =
      typeof want === 'string' && typeof actual === 'string'
        ? fold(want) === fold(actual)
        : want === actual;
    return !pass || stack.length === 0
      ? result(pass, stack, `expected ${describeValue(want)}, got ${describeValue(actual)}`)
      : undefined;
  }
  const difference = shapeDifference(want, wanted, actual, received);
  if (difference !== undefined) return result(false, stack, difference, true);
  if (wanted !== undefined) {
    stack.push({ want: want as Container, actual: actual as Container, members: wanted, next: 0 });
  }
  return undefined;
}

function referenceMember(value: Container, key: Member, name: string): unknown {
  if (typeof key === 'string') checkReferenceText(key, name);
  else if (!Object.hasOwn(value, key)) {
    throw new TypeError(`${name}: expected array item ${key} is missing; use a JSON value`);
  }
  return value[key];
}

function checkReferenceText(text: string, name: string): void {
  if (!text.isWellFormed()) {
    throw new TypeError(`${name}: expected contains a lone surrogate; use valid Unicode`);
  }
}

/** Container shape reads lengths and keys, never their values. */
function membersOf(value: unknown, name: string, side: 'expected' | 'output'): Members | undefined {
  if (value === null) return undefined;
  switch (typeof value) {
    case 'object':
      if (Array.isArray(value)) {
        const length: unknown = value.length;
        if (!isArrayLength(length)) throw invalidArrayLength(name, side, length);
        return length;
      }
      if (isPlainObject(value)) return Object.keys(value);
      throw new TypeError(
        `${name}: exact compares plain JSON values, got ${Object.prototype.toString.call(value)}`,
      );
    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(
          `${name}: ${side} must be a finite number, got ${describeValue(value)}; use a finite JSON number`,
        );
      }
      return undefined;
    case 'string':
      if (side === 'expected') checkReferenceText(value, name);
      return undefined;
    case 'boolean':
      return undefined;
    default:
      if (side === 'output') return undefined;
      throw new TypeError(
        `${name}: expected must be a plain JSON value, got ${describeValue(value)}; use a JSON value`,
      );
  }
}

function invalidArrayLength(name: string, side: 'expected' | 'output', length: unknown): TypeError {
  const received = typeof length === 'number' ? describeValue(length) : typeof length;
  return new TypeError(
    `${name}: ${side} array length must be an unsigned 32-bit integer, got ${received}; use a JSON array`,
  );
}

function shapeDifference(
  want: unknown,
  wanted: Members | undefined,
  actual: unknown,
  received: Members | undefined,
): string | undefined {
  let keysDiffer = false;
  if (wanted !== undefined && received !== undefined && typeof wanted === typeof received) {
    if (count(wanted) === count(received)) {
      if (typeof wanted === 'number') return undefined;
      const keys = new Set(received as string[]);
      if (wanted.every((key) => keys.has(key))) {
        wanted.sort();
        return undefined;
      }
      keysDiffer = true;
    }
  }
  return `expected ${describeNode(want, wanted)}, got ${describeNode(actual, received)}${keysDiffer ? '; keys differ' : ''}`;
}

function describeNode(value: unknown, members: Members | undefined): string {
  if (members === undefined) return describeValue(value);
  return typeof members === 'number'
    ? `array (items: ${members})`
    : `object (keys: ${members.length})`;
}

function result(
  pass: boolean,
  stack: readonly Cursor[],
  reason: string,
  showPath = false,
): ScoreValue {
  if (!showPath && stack.length === 0) return { value: Number(pass), pass, reason };
  const path = stack.map(({ members, next }) =>
    typeof members === 'number' ? next - 1 : (members[next - 1] as string),
  );
  return {
    value: Number(pass),
    pass,
    reason: `at ${describeValue(path)}: ${reason}`,
  };
}
