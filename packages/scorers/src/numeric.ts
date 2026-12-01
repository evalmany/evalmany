import type { Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { expectedFrom, pickOutput } from './common.js';

export interface NumericOptions<O, E> {
  /** Name of the scorer. Default: `numeric`. */
  name?: string | undefined;
  /** Largest allowed difference. Must be a finite number of zero or more. Default: 0. */
  tolerance?: number | undefined;
  /**
   * With a scale, the value is `max(0, 1 - d / scale)`, where d is the difference. Without one, the
   * value is 1 when the score passes and 0 when it does not. Must be a finite number above zero.
   */
  scale?: number | undefined;
  /** Picks the number to score. Default: the output itself. */
  output?: ((output: O) => number | undefined) | undefined;
  /**
   * The expected number: a number, or a function that picks it from the `expected` of the case.
   * Default: the `expected` of the case. A case without `expected`, a function that returns
   * `undefined`, and a value that is not a finite number end the trial in `error`: they are
   * mistakes in the dataset, not wrong answers.
   */
  expected?: number | ((expected: E) => number | undefined) | undefined;
}

const OPTIONS = optionNames<NumericOptions<unknown, unknown>>({
  name: true,
  tolerance: true,
  scale: true,
  output: true,
  expected: true,
});

/** Passes when the output is within `tolerance` of the expected number. Non-finite numbers throw. */
export function numeric<O = unknown, E = unknown>(
  options: NumericOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('numeric', options, OPTIONS);
  const { name = 'numeric', tolerance = 0, scale, output, expected } = options;
  if (!(Number.isFinite(tolerance) && tolerance >= 0)) {
    throw new RangeError(
      `${name}: tolerance must be a finite number of 0 or more, got ${describeValue(tolerance)}`,
    );
  }
  if (scale !== undefined && !(Number.isFinite(scale) && scale > 0)) {
    throw new RangeError(
      `${name}: scale must be a finite number above 0, got ${describeValue(scale)}`,
    );
  }
  const wanted = expectedFrom(name, expected, (value) => finite(name, 'expected', value));
  return {
    name,
    version: '3',
    score({ evalCase, output: raw }) {
      const want = wanted(evalCase);
      const actual = finite(name, 'output', pickOutput(raw, output));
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
    throw new TypeError(`${name}: ${label} must be a finite number, got ${describeValue(value)}`);
  }
  return value;
}
