import type { EvalCase, Scorer } from '@trialkit/core';
import { pickExpected, pickOutput, show } from './common.js';

export interface NumericOptions<I, O, E> {
  /** Name of the scorer. Default: `numeric`. */
  name?: string;
  /** Largest allowed difference. Must be a finite number of zero or more. Default: 0. */
  tolerance?: number;
  /**
   * With a scale, the value is `max(0, 1 - d / scale)`, where d is the difference. Without one, the
   * value is 1 when the score passes and 0 when it does not. Must be a finite number above zero.
   */
  scale?: number;
  /** Picks the number to score. Default: the output itself. */
  output?: (output: O) => number;
  /** Picks the expected number. Default: `evalCase.expected`. `undefined` throws (the case has no expected value). */
  expected?: (evalCase: EvalCase<I, E>) => number | undefined;
}

/** Passes when the output is within `tolerance` of the expected number. Non-finite numbers throw. */
export function numeric<I = unknown, O = unknown, E = unknown>(
  options: NumericOptions<I, O, E> = {},
): Scorer<I, O, E> {
  const { name = 'numeric', tolerance = 0, scale, output, expected } = options;
  if (!(Number.isFinite(tolerance) && tolerance >= 0)) {
    throw new RangeError(
      `${name}: tolerance must be a finite number of 0 or more, got ${show(tolerance)}`,
    );
  }
  if (scale !== undefined && !(Number.isFinite(scale) && scale > 0)) {
    throw new RangeError(`${name}: scale must be a finite number above 0, got ${show(scale)}`);
  }
  return {
    name,
    version: '1',
    score({ evalCase, output: raw }) {
      const actual = finite(name, 'output', pickOutput(raw, output));
      const want = finite(name, 'expected', pickExpected(evalCase, name, expected));
      const d = Math.abs(actual - want);
      const pass = d <= tolerance;
      const value = scale === undefined ? Number(pass) : Math.max(0, 1 - d / scale);
      return {
        value,
        pass,
        reason: `expected ${want} (tolerance ${tolerance}), got ${actual}; off by ${d}`,
      };
    },
  };
}

function finite(name: string, label: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name}: ${label} must be a finite number, got ${show(value)}`);
  }
  return value;
}
