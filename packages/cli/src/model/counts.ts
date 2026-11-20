/** A count or an aggregate cannot be represented exactly by an ECMAScript number. */
export class UnsafeCount extends Error {
  context?: string;

  constructor(
    readonly what: string,
    readonly values: readonly number[],
  ) {
    super(`${what} exceeds 2^53 - 1: ${values.map(String).join(' + ')}`);
    this.name = 'UnsafeCount';
  }
}

/** A non-negative integer whose value is exact in binary64. */
export function safeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Adds non-negative counts without passing the safe-integer limit. */
export function addCounts(what: string, ...values: number[]): number {
  let total = 0;
  for (const value of values) {
    if (!safeCount(value) || value > Number.MAX_SAFE_INTEGER - total)
      throw new UnsafeCount(what, values);
    total += value;
  }
  return total;
}

/**
 * Adds `count(item)` of each item, one item at a time, so an overflow names the total so far and
 * the count that crossed the limit.
 */
export function sumCounts<T>(
  what: string,
  items: readonly T[],
  count: (item: T) => number,
): number {
  return items.reduce((total, item) => addCounts(what, total, count(item)), 0);
}

/** Runs `work`. An `UnsafeCount` without a context gets `context`, the run or the series. */
export function inContext<T>(context: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof UnsafeCount) error.context ??= context;
    throw error;
  }
}
