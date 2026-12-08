import type { Scorer } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import { checkName, expectedFrom, pickOutput } from './common.js';

export interface NumericOptions<O, E> {
  /** Name of the scorer. Default: `numeric`. */
  name?: string | undefined;
  /** Largest allowed difference. Must be a finite number of zero or more. Default: 0. */
  tolerance?: number | undefined;
  /** Fraction of the larger magnitude allowed as a difference. Finite and non-negative. Default: 0. */
  relativeTolerance?: number | undefined;
  /**
   * A positive number gives `max(0, 1 - d / scale)`. `'relative'` gives `1 - d / (|a| + |b|)`.
   * Without a scale, the value is binary. Scale does not change the verdict.
   */
  scale?: number | 'relative' | undefined;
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
  relativeTolerance: true,
  scale: true,
  output: true,
  expected: true,
});

/** Compares finite numbers with absolute and relative tolerances. */
export function numeric<O = unknown, E = unknown>(
  options: NumericOptions<O, E> = {},
): Scorer<unknown, O, E> {
  rejectUnknownKeys('numeric', options, OPTIONS);
  const {
    name = 'numeric',
    tolerance = 0,
    relativeTolerance = 0,
    scale,
    output,
    expected,
  } = options;
  checkName('numeric', name);
  nonNegative(name, 'tolerance', tolerance);
  nonNegative(name, 'relativeTolerance', relativeTolerance);
  if (scale !== undefined && scale !== 'relative' && !(Number.isFinite(scale) && scale > 0)) {
    throw new RangeError(
      `${name}: scale must be 'relative' or a finite number above 0, got ${describeValue(scale)}`,
    );
  }
  const wanted = expectedFrom(name, expected, (value) => finite(name, 'expected', value));
  const limits =
    relativeTolerance === 0
      ? `tolerance ${tolerance}`
      : `tolerance ${tolerance}, relative tolerance ${relativeTolerance}`;
  return {
    name,
    version: '4',
    score({ evalCase, output: raw }) {
      const want = wanted(evalCase);
      const actual = finite(name, 'output', pickOutput(raw, output));
      const d = Math.abs(actual - want);
      const pass = withinTolerance(actual, want, d, tolerance, relativeTolerance);
      let value = Number(pass);
      if (scale === 'relative') value = relativeSimilarity(actual, want, d);
      else if (scale !== undefined) value = Math.max(0, 1 - d / scale);
      return {
        value,
        pass,
        reason: `expected ${want} (${limits}), got ${actual}; off by ${d}`,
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

function nonNegative(name: string, option: string, value: number): void {
  if (!(Number.isFinite(value) && value >= 0)) {
    throw new RangeError(
      `${name}: ${option} must be a finite number of 0 or more, got ${describeValue(value)}`,
    );
  }
}

function withinTolerance(
  a: number,
  b: number,
  d: number,
  absolute: number,
  relative: number,
): boolean {
  if (d <= absolute) return true;
  if (relative === 0) return false;
  const largest = Math.max(Math.abs(a), Math.abs(b));
  if (Number.isFinite(d)) return d <= relative * largest;
  // A power-of-two rescale keeps both sides comparable when the difference overflows.
  return Math.abs(a / 2 - b / 2) <= relative * (largest / 2);
}

/** Relative similarity of two finite doubles, with their already computed absolute difference. */
export function relativeSimilarity(a: number, b: number, d: number): number {
  if (d === 0) return 1;
  const total = Math.abs(a) + Math.abs(b);
  if (Number.isFinite(total)) return 1 - d / total;
  return 1 - Math.abs(a / 2 - b / 2) / (Math.abs(a / 2) + Math.abs(b / 2));
}
