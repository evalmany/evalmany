import {
  type EvalCase,
  isInfrastructureError,
  type Span,
  type ToolCall,
  toolCallsOf,
} from '@evalmany/core';
import { isSkipSignal } from '@evalmany/core/internal';
import { describeValue, errorMessage, misuseError } from '@evalmany/core/util';

/**
 * The tool calls that the spans record. A tool operation without a name is invalid evidence, not a
 * wrong answer, so it throws `misuseError`: the trial ends in `error`, not in `fail`. Calls that a
 * task returns are checked by the scorer, and a bad one fails.
 */
export function recordedCalls(name: string, spans: readonly Span[]): ToolCall[] {
  const calls = toolCallsOf(spans);
  for (const [index, call] of calls.entries()) {
    if (call.name === null || call.name === '') {
      throw misuseError(
        `${name}: call ${index + 1} must have a name that is not empty, got ${describeValue(call.name)}`,
      );
    }
  }
  return calls;
}

/** Returns the output, or the field that `pick` selects from it. */
export function pickOutput<O>(output: O, pick: ((output: O) => unknown) | undefined): unknown {
  return pick ? pick(output) : output;
}

type ExpectedPicker = (expected: unknown) => unknown;

function isPicker(option: unknown): option is ExpectedPicker {
  return typeof option === 'function';
}

/**
 * Reads the `expected` option of a scorer: a value, or a function of the `expected` of the case.
 * Without the option, the value is the `expected` of the case. `null` and `undefined` both count as
 * absent, for the `expected` of the case and for the result of the function. A case that has no
 * `expected` value throws, and so does a picker that returns no value or a value that `check`
 * refuses. A bad reference is misuse: the trial ends in
 * `error`, not `fail`. Infrastructure errors from the picker or the check keep their class.
 * An option that is `null` itself is a value, not an absent one.
 *
 * `check` validates a value and turns it into what the scorer uses. It runs on a value from the
 * option when the scorer is made, so that a bad option fails at once, and on the value of each
 * case otherwise.
 */
export function expectedFrom<T>(
  name: string,
  option: unknown,
  check: (value: unknown) => T,
): (evalCase: EvalCase<unknown, unknown>) => T {
  if (option !== undefined && !isPicker(option)) {
    const fixed = check(option);
    return () => fixed;
  }
  return (evalCase) => {
    const { expected } = evalCase;
    if (expected == null) {
      throw misuseError(`${name}: case ${evalCase.id} has no expected value`);
    }
    let value: unknown = expected;
    if (isPicker(option)) {
      try {
        value = option(expected);
      } catch (error) {
        if (isSkipSignal(error) || isInfrastructureError(error)) throw error;
        throw misuseError(
          `${name}: expected picker failed for case ${evalCase.id}: ${errorMessage(error)}; return a reference value`,
          { cause: error },
        );
      }
    }
    if (value == null) {
      throw misuseError(`${name}: expected picker returned no value for case ${evalCase.id}`);
    }
    return checkReference(check, value);
  };
}

function checkReference<T>(check: (value: unknown) => T, value: unknown): T {
  try {
    return check(value);
  } catch (error) {
    if (isInfrastructureError(error)) throw error;
    throw misuseError(errorMessage(error), { cause: error });
  }
}

/** Returns the value when it is a string. Anything else throws a TypeError. */
export function requireString(name: string, label: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${name}: ${label} must be a string, got ${describeValue(value)}`);
  }
  return value;
}

/** Throws a RangeError unless the option is a number from 0 to 1. */
export function assertUnit(name: string, option: string, value: number): void {
  if (typeof value !== 'number' || !(value >= 0 && value <= 1)) {
    throw new RangeError(`${name}: ${option} must be from 0 to 1, got ${describeValue(value)}`);
  }
}

/**
 * ECMAScript whitespace, the set `String.prototype.trim` removes: U+FEFF included, U+0085 and
 * U+001C–U+001F excluded. Every scorer that splits or collapses text uses this set, in both
 * languages.
 */
export const ECMA_WHITESPACE =
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

/** Throws a TypeError unless `name` is a string with a character that is not whitespace. */
export function checkName(who: string, name: unknown): void {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new TypeError(`${who}: name must be a nonblank string, got ${describeValue(name)}`);
  }
}

/** Throws a RangeError unless an option that is set is an integer of `minimum` or more. */
export function checkInteger(
  name: string,
  option: string,
  value: number | undefined,
  minimum: number,
): void {
  if (value !== undefined && !(Number.isInteger(value) && value >= minimum)) {
    throw new RangeError(
      `${name}: ${option} must be a finite integer of ${minimum} or more, got ${describeValue(value)}`,
    );
  }
}

/** A length read from an array may have come from a proxy. */
export function isArrayLength(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff;
}

/** Kahan summation of non-negative scores in their evaluation order. */
export function sumSimilarities(values: readonly number[], start = 0): number {
  let total = 0;
  let error = 0;
  for (let i = start; i < values.length; i++) {
    const corrected = (values[i] ?? 0) - error;
    const next = total + corrected;
    error = next - total - corrected;
    total = next;
  }
  return total;
}

/** Interior thresholds allow binary64 roundoff, not a change to the score value. */
export function meetsSimilarityThreshold(
  value: number,
  threshold: number,
  allowance?: number,
): boolean {
  if (value >= threshold) return true;
  return value > 0 && threshold < 1 && threshold - value <= (allowance ?? threshold * 1e-15);
}

/** The heading shared by the aggregate similarity reasons. */
export function similarityHeading(value: number, threshold: number, pass: boolean): string {
  const rounded = pass && value < threshold ? ' (within rounding)' : '';
  return `similarity ${value} (minimum ${threshold})${rounded}`;
}
