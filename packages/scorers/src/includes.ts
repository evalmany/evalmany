import type { EvalCase, Scorer } from '@trialkit/core';
import { pickExpected, pickOutput, requireString, show } from './common.js';

export interface IncludesOptions<I, O, E> {
  /** Name of the scorer. Default: `includes`. */
  name?: string;
  /**
   * The strings to find: one string or an array of strings. A function picks them from the case.
   * Default: `evalCase.expected`.
   */
  expected?:
    | string
    | readonly string[]
    | ((evalCase: EvalCase<I, E>) => string | readonly string[]);
  /**
   * `all`: the value is the fraction of the strings found, and the score passes when all are found.
   * `any`: the value is 1 when one string is found, else 0. Default: `all`.
   */
  mode?: 'all' | 'any';
  /** Match without regard to case. Default: false. */
  ignoreCase?: boolean;
  /** Picks the string to search. Default: the output itself. */
  output?: (output: O) => string;
}

/** Passes when the output contains the expected strings. The output must be a string. */
export function includes<I = unknown, O = unknown, E = unknown>(
  options: IncludesOptions<I, O, E> = {},
): Scorer<I, O, E> {
  const { name = 'includes', mode = 'all', ignoreCase = false, output, expected } = options;
  if (mode !== 'all' && mode !== 'any') {
    throw new TypeError(`${name}: mode must be "all" or "any", got ${show(mode)}`);
  }
  const literal =
    typeof expected === 'function' || expected === undefined
      ? undefined
      : toNeedles(name, expected, 'expected');
  const fromCase = typeof expected === 'function' ? expected : undefined;
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const text = requireString(name, 'output', pickOutput(raw, output));
      const want =
        literal ??
        toNeedles(
          name,
          pickExpected(evalCase, name, fromCase),
          `expected value of case ${evalCase.id}`,
        );
      const haystack = ignoreCase ? text.toLowerCase() : text;
      const found = want.filter((needle) =>
        haystack.includes(ignoreCase ? needle.toLowerCase() : needle),
      );
      const pass = mode === 'all' ? found.length === want.length : found.length > 0;
      const value = mode === 'all' ? found.length / want.length : Number(pass);
      const quantifier = mode === 'all' ? 'all of' : 'any of';
      return {
        value,
        pass,
        reason: `expected ${quantifier} ${show(want)} in ${show(text)}; found ${show(found)}`,
      };
    },
  };
}

function toNeedles(name: string, value: unknown, label: string): string[] {
  const list: unknown = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(list) || list.length === 0 || !list.every((s) => typeof s === 'string')) {
    throw new TypeError(
      `${name}: ${label} must be a string or a non-empty array of strings, got ${show(value)}`,
    );
  }
  return list;
}
