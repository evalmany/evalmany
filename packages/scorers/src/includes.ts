import type { Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { checkName, expectedFrom, pickOutput, requireString } from './common.js';
import { lowercase } from './lowercase.js';

/** One string, or an array of strings. */
type Needles = string | readonly string[];

export interface IncludesOptions<O, E> {
  /** Name of the scorer. Default: `includes`. */
  name?: string | undefined;
  /**
   * The strings to find: one string or an array of strings, or a function that picks them from the
   * `expected` of the case. They must not be empty. Default: the `expected` of the case. A case
   * without `expected`, a function that returns `undefined`, and strings that are not valid end the
   * trial in `error`: they are mistakes in the dataset, not wrong answers.
   */
  expected?: Needles | ((expected: E) => Needles | undefined) | undefined;
  /**
   * `all`: the value is the fraction of the strings found, and the score passes when all are found.
   * `any`: the value is 1 when one string is found, else 0. Default: `all`.
   */
  mode?: 'all' | 'any' | undefined;
  /** Match without regard to case. Default: false. */
  ignoreCase?: boolean | undefined;
  /** Picks the string to search. Default: the output itself. */
  output?: ((output: O) => string | undefined) | undefined;
}

const OPTIONS = optionNames<IncludesOptions<unknown, unknown>>({
  name: true,
  expected: true,
  mode: true,
  ignoreCase: true,
  output: true,
});

/**
 * Passes when the output contains every expected string (`mode: 'all'`) or at least one
 * (`'any'`). The output must be a string.
 */
export function includes<O = unknown, E = unknown>(
  options: IncludesOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('includes', options, OPTIONS);
  const { name = 'includes', mode = 'all', ignoreCase = false, output, expected } = options;
  checkName('includes', name);
  if (typeof ignoreCase !== 'boolean') {
    throw new TypeError(
      `${name}: ignoreCase must be a boolean, got ${describeValue(ignoreCase)}; pass a boolean, not a string or container`,
    );
  }
  if (mode !== 'all' && mode !== 'any') {
    throw new TypeError(`${name}: mode must be "all" or "any", got ${describeValue(mode)}`);
  }
  const needles = expectedFrom(name, expected, (value) => toNeedles(name, value));
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const want = needles(evalCase);
      const text = requireString(name, 'output', pickOutput(raw, output));
      const haystack = ignoreCase ? lowercase(text) : text;
      const found = want.filter((needle) =>
        haystack.includes(ignoreCase ? lowercase(needle) : needle),
      );
      const pass = mode === 'all' ? found.length === want.length : found.length > 0;
      const value = mode === 'all' ? found.length / want.length : Number(pass);
      const quantifier = mode === 'all' ? 'all of' : 'any of';
      return {
        value,
        pass,
        reason: `expected ${quantifier} ${describeValue(want)} in ${describeValue(text)}; found ${describeValue(found)}`,
      };
    },
  };
}

/** An empty string is in every text, so it would pass whatever the output is. */
function toNeedles(name: string, value: unknown): string[] {
  let list: unknown = value;
  if (typeof value === 'string') list = [value];
  else if (Array.isArray(value)) list = Array.from(value);
  if (
    !Array.isArray(list) ||
    list.length === 0 ||
    !list.every((item) => typeof item === 'string' && item !== '')
  ) {
    throw new TypeError(
      `${name}: expected must be a non-empty string or a non-empty array of non-empty strings, got ${describeValue(value)}`,
    );
  }
  return list;
}
