import type { CaseRecord } from '../read/types.js';
import { addCounts } from './counts.js';
import type { PairedRateChange } from './types.js';

/** Maximum enumerated terms across one comparison. */
const MAX_TERMS = 10_000_000;

/**
 * Agresti–Min Wald+2, extended through the first two moments of case-rate differences.
 * The sample unit is a case, never a trial. See spec/usage-and-rates.md.
 */
export function pairedChange(
  pairs: readonly { base: Counts; head: Counts }[],
  reason?: string,
): PairedRateChange {
  let before = 0;
  let after = 0;
  let total = 0;
  let squares = 0;
  let baseTrials = 0;
  let headTrials = 0;
  const infer = reason === undefined && pairs.length > 0;
  for (const { base, head } of pairs) {
    const bn = addCounts('paired base case trials', base.passes, base.failures);
    const hn = addCounts('paired head case trials', head.passes, head.failures);
    if (bn === 0 || hn === 0)
      throw new RangeError('pairedChange: each case needs counted trials on both sides');
    baseTrials = addCounts('counted trials', baseTrials, bn);
    headTrials = addCounts('counted trials', headTrials, hn);
    const b = base.passes / bn;
    const h = head.passes / hn;
    before += b;
    after += h;
    if (infer) {
      const d = h - b;
      total += d;
      squares += d * d;
    }
  }
  const n = pairs.length;
  let change: PairedRateChange['change'] = null;
  if (infer) {
    const adjusted = n + 2;
    const mean = total / adjusted;
    const variance = (squares + 1) / adjusted - mean * mean;
    const radius = 1.959963984540054 * Math.sqrt(Math.max(0, variance) / adjusted);
    change = {
      difference: total / n,
      low: n === 1 ? -1 : Math.max(-1, mean - radius),
      high: n === 1 ? 1 : Math.min(1, mean + radius),
    };
  }
  return {
    base: n ? before / n : null,
    head: n ? after / n : null,
    cases: n,
    baseTrials,
    headTrials,
    change,
    ...(reason !== undefined && { reason }),
  };
}

type Counts = Pick<CaseRecord, 'passes' | 'failures'>;

/** A Fisher tail has too many possible tables for an interactive comparison. */
export class FisherLimitError extends Error {
  context?: string;

  constructor(base: Counts, head: Counts, terms: number, limit = MAX_TERMS, used?: number) {
    super(
      (used === undefined
        ? `Fisher test has ${terms} terms (limit ${limit}); `
        : `Fisher work needs ${terms} more terms (${used} used; limit ${limit}); `) +
        `base ${base.passes} pass + ${base.failures} fail; ` +
        `head ${head.passes} pass + ${head.failures} fail`,
    );
    this.name = 'FisherLimitError';
  }
}

/** Preflight work shared by every selected series; exact constant tails cost nothing. */
export class FisherBudget {
  private used = 0;

  constructor(private readonly limit = MAX_TERMS) {}

  reserve(base: Counts, head: Counts, context: string): void {
    addCounts('Fisher counts', base.passes, base.failures, head.passes, head.failures);
    const most = Math.min(base.passes + head.passes, head.passes + head.failures);
    if (head.passes === most) return;
    const terms = most - Math.max(0, head.passes - base.failures) + 1;
    if (terms > this.limit - this.used) {
      const error = new FisherLimitError(base, head, terms, this.limit, this.used);
      error.context = context;
      throw error;
    }
    this.used += terms;
  }
}

/**
 * The one-sided Fisher tail of a case whose outcome fell. Mode-centered relative weights avoid
 * overflow and use the binary64 operation order in spec/usage-and-rates.md.
 */
export function fallPValue(base: Counts, head: Counts): number {
  const size = addCounts('Fisher counts', base.passes, base.failures, head.passes, head.failures);
  const headTrials = head.passes + head.failures;
  const passes = base.passes + head.passes;
  const failures = base.failures + head.failures;
  const fewest = Math.max(0, headTrials - failures);
  const most = Math.min(passes, headTrials);
  const terms = most - fewest + 1;
  if (head.passes === most) return 1;
  if (terms > MAX_TERMS) throw new FisherLimitError(base, head, terms);

  const mode = Math.max(
    fewest,
    Math.min(most, Math.floor(((headTrials + 1) * (passes + 1)) / (size + 2))),
  );
  let total = 1;
  let tail = mode <= head.passes ? 1 : 0;
  let weight = 1;
  for (let k = mode; k > fewest; k--) {
    weight = weight * (k / (passes - k + 1)) * ((failures - headTrials + k) / (headTrials - k + 1));
    total += weight;
    if (k - 1 <= head.passes) tail += weight;
  }
  weight = 1;
  for (let k = mode + 1; k <= most; k++) {
    weight = weight * ((passes - k + 1) / k) * ((headTrials - k + 1) / (failures - headTrials + k));
    total += weight;
    if (k <= head.passes) tail += weight;
  }
  return tail / total;
}
