export interface Interval {
  low: number;
  high: number;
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
