import type { EvalCase } from '@trialkit/core';

/** Options that pick the field to score and the expected value. */
export interface PickOptions<I, O, E, T, X> {
  /** Picks the field to score. Default: the output itself. */
  output?: (output: O) => T;
  /** Picks the expected value. Default: `evalCase.expected`. */
  expected?: (evalCase: EvalCase<I, E>) => X;
}

const MAX_SHOWN = 200;

/** Returns the output, or the field that `pick` selects from it. */
export function pickOutput<O, T>(output: O, pick: ((output: O) => T) | undefined): T {
  return pick ? pick(output) : (output as unknown as T);
}

/** Returns the expected value of the case. A missing value (`undefined`) throws. */
export function pickExpected<I, E, X>(
  evalCase: EvalCase<I, E>,
  name: string,
  pick: ((evalCase: EvalCase<I, E>) => X) | undefined,
): X {
  const value: X | E | undefined = pick ? pick(evalCase) : evalCase.expected;
  if (value === undefined) throw new Error(`${name}: case ${evalCase.id} has no expected value`);
  return value as X;
}

/** Describes a value for a reason: its JSON text, clipped to 200 characters. */
export function show(value: unknown): string {
  const text = typeof value === 'bigint' ? `${value}n` : (JSON.stringify(value) ?? String(value));
  const chars = Array.from(text);
  return chars.length > MAX_SHOWN ? `${chars.slice(0, MAX_SHOWN).join('')}…` : text;
}

/** Returns the value when it is a string. Anything else throws a TypeError. */
export function requireString(name: string, label: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${name}: ${label} must be a string, got ${show(value)}`);
  }
  return value;
}

/** Throws a RangeError unless the option is a number from 0 to 1. */
export function assertUnit(name: string, option: string, value: number): void {
  if (!(value >= 0 && value <= 1)) {
    throw new RangeError(`${name}: ${option} must be from 0 to 1, got ${show(value)}`);
  }
}
