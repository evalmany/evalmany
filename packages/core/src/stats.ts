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
  if (!Number.isInteger(passes) || !Number.isInteger(n) || n < 0 || passes < 0 || passes > n) {
    throw new RangeError(`wilson: need integers 0 <= passes <= n, got passes=${passes}, n=${n}`);
  }
  if (n === 0) return { low: 0, high: 1 };

  const p = passes / n;
  const z2 = Z_95 * Z_95;
  const denominator = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denominator;
  const half = (Z_95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;

  return {
    low: passes === 0 ? 0 : center - half,
    high: passes === n ? 1 : center + half,
  };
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
    low: difference - Math.hypot(pa - ia.low, ib.high - pb),
    high: difference + Math.hypot(ia.high - pa, pb - ib.low),
  };
}
