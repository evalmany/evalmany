import { describeValue } from './text.js';
import type { CaseResult } from './types.js';

export interface Interval {
  low: number;
  high: number;
}

export interface Rate {
  passes: number;
  n: number;
}

export interface RateDifference extends Interval {
  /** `a.passes / a.n - b.passes / b.n` */
  difference: number;
}

const Z_95 = 1.959963984540054;

/** The 95% Wilson score interval of a pass rate. With n = 0 the interval is [0, 1]. */
export function wilson(passes: number, n: number): Interval {
  const valid = Number.isInteger(passes) && Number.isInteger(n) && passes >= 0 && passes <= n;
  if (!valid) {
    throw new RangeError(
      `wilson: need integers 0 <= passes <= n, got passes=${describeValue(passes)}, n=${describeValue(n)}`,
    );
  }
  if (n === 0) return { low: 0, high: 1 };
  return scoreBounds(passes / n, n);
}

/**
 * Wilson's 95% score formula for a rate and any finite `n > 0`. With a whole count it is `wilson`.
 * An effective number of observations, such as trials divided by a design effect, widens it.
 * For non-binary scores the result is an approximation. Throws a `RangeError` unless
 * `0 <= rate <= 1` and `n > 0` is finite.
 */
export function scoreInterval(rate: number, n: number): Interval {
  const valid =
    typeof rate === 'number' &&
    typeof n === 'number' &&
    rate >= 0 &&
    rate <= 1 &&
    n > 0 &&
    Number.isFinite(n);
  if (!valid) {
    throw new RangeError(
      `scoreInterval: need 0 <= rate <= 1 and a finite n > 0, got rate=${describeValue(rate)}, n=${describeValue(n)}`,
    );
  }
  return scoreBounds(rate, n);
}

/** Wilson's formula. A rate of 0 or 1 gets its exact limit at that end. */
function scoreBounds(p: number, n: number): Interval {
  const z2 = Z_95 * Z_95;
  const denominator = n + z2;
  const center = (p * n + z2 / 2) / denominator;
  const half = (Z_95 * Math.sqrt(p * (1 - p) * n + z2 / 4)) / denominator;

  return {
    low: p === 0 ? 0 : Math.max(0, center - half),
    high: p === 1 ? 1 : Math.min(1, center + half),
  };
}

/** The probability that at least one of k trials passes, estimated without replacement. */
export function passAtK(passes: number, n: number, k: number): number {
  validatePassK('passAtK', passes, n, k);
  if (passes === 0) return 0;
  if (k === 1) return passes / n;
  const failures = n - passes;
  if (k > failures || passes > n - k) return 1;
  let none = 1;
  let hit = 0;
  for (let i = 0; i < k; i++) {
    const remaining = n - i;
    if (none > 0.5) hit += none * (passes / remaining);
    none *= (failures - i) / remaining;
  }
  return none > 0.5 ? hit : 1 - none;
}

/** The probability that all k trials pass, estimated without replacement. */
export function passHatK(passes: number, n: number, k: number): number {
  validatePassK('passHatK', passes, n, k);
  return allPass(passes, n, k);
}

function validatePassK(name: string, passes: number, n: number, k: number): void {
  if (
    !(Number.isInteger(passes) && Number.isInteger(n) && Number.isInteger(k)) ||
    passes < 0 ||
    passes > n ||
    k < 1 ||
    k > n
  ) {
    throw new RangeError(
      `${name}: need integers 0 <= passes <= n and 1 <= k <= n, got passes=${describeValue(passes)}, n=${describeValue(n)}, k=${describeValue(k)}`,
    );
  }
}

function allPass(good: number, n: number, k: number): number {
  if (good < k) return 0;
  if (good === n) return 1;
  let product = 1;
  for (let i = 0; product > 0 && i < k; i++) product *= (good - i) / (n - i);
  return product;
}

/**
 * `sqrt(x² + y²)`. `Math.hypot` and `math.hypot` of Python round differently in the last bit; this
 * takes basic operations only, so both languages give the same bits for an interval.
 */
function hypot(x: number, y: number): number {
  return Math.sqrt(x * x + y * y);
}

/**
 * The difference of two independent pass rates, `a - b`, with its 95% interval
 * (Newcombe's hybrid score method, from the two Wilson intervals).
 */
export function rateDifference(a: Rate, b: Rate): RateDifference {
  if (a.n === 0 || b.n === 0) throw new RangeError('rateDifference: each rate needs n > 0');
  const pa = a.passes / a.n;
  const pb = b.passes / b.n;
  const ia = wilson(a.passes, a.n);
  const ib = wilson(b.passes, b.n);
  const difference = pa - pb;
  return {
    difference,
    low: difference - hypot(pa - ia.low, ib.high - pb),
    high: difference + hypot(ia.high - pa, pb - ib.low),
  };
}

/** Add one case to mutable case and trial pass counts, using the `passRates` denominator. */
export function addPassRateCase(
  { cases, trials }: { cases: Rate; trials: Rate },
  { outcome, passes, failures }: Pick<CaseResult, 'outcome' | 'passes' | 'failures'>,
): void {
  if (outcome !== 'pass' && outcome !== 'fail') return;
  cases.passes += Number(outcome === 'pass');
  cases.n += 1;
  trials.passes += passes;
  trials.n += passes + failures;
}

/**
 * The pass counts of the cases that ran to a verdict. `cases` counts the cases with the outcome
 * `pass` out of the cases with the outcome `pass` or `fail`. `trials` counts the passing trials out
 * of the counted trials (pass and fail trials) of those cases. A case with another outcome (`error`,
 * `skip`, `xfail` or `xpass`) is in neither count. `rate()` counts this way, so a report and a set
 * check give the same numbers. With no case that has a verdict, `n` is `0` in both.
 */
export function passRates(
  results: readonly Pick<CaseResult, 'outcome' | 'passes' | 'failures'>[],
): {
  cases: Rate;
  trials: Rate;
} {
  const counts = { cases: { passes: 0, n: 0 }, trials: { passes: 0, n: 0 } };
  for (const result of results) addPassRateCase(counts, result);
  return counts;
}
