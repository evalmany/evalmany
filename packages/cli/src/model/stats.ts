import { type Rate, rateDifference } from '@trialkit/core';
import type { CaseRecord } from '../read/types.js';
import { addCounts } from './counts.js';

/** The share of comparisons in which `detectableFall` detects its fall. */
const POWER = 0.8;
/** How close `detectableFall` comes to the smallest fall: 0.01 percentage points. */
const TOLERANCE = 1e-4;
/** A base count less likely than this does not change the power by a visible amount. */
const NEGLIGIBLE = 1e-12;
/** Maximum terms in either binomial distribution or a Fisher tail. */
const MAX_TERMS = 10_000_000;

type FallResult = number | null | 'too many trials to compute';

/**
 * The smallest fall of the trial pass rate, from the base rate, that the rate rule detects in 80% of
 * comparisons with these numbers of counted trials; null when not even a fall to 0 is detected that
 * often, or a reason when the binomial distributions exceed the term limit. The rule fires when the
 * 95% interval of the change (`rateDifference`) is below 0. The
 * chance is exact under the model of independent trials: the base passes are binomial at the base
 * rate, and the head passes binomial at the lower rate. Trials that agree more than independent
 * ones (one case run several times, a shared cache) make the real smallest fall larger.
 */
export function detectableFall(base: Rate, head: Rate): FallResult {
  if (base.n >= MAX_TERMS || head.n >= MAX_TERMS) return 'too many trials to compute';
  const baseRate = base.passes / base.n;
  if (baseRate === 0) return null;
  // The firing limits rise with the base count, so each power calculation streams the head CDF.
  const counts: { weight: number; limit: number }[] = [];
  let passes = 0;
  for (const weight of binomial(base.n, baseRate)) {
    if (weight >= NEGLIGIBLE) {
      counts.push({ weight, limit: firingLimit({ passes, n: base.n }, head.n) });
    }
    passes++;
  }
  const power = (headRate: number): number => {
    const chances = binomial(head.n, headRate);
    let through = -1;
    let below = 0;
    let result = 0;
    for (const { weight, limit } of counts) {
      if (limit < 0) continue;
      while (through < limit) {
        below += chances.next().value ?? 0;
        through++;
      }
      result += weight * below;
    }
    return result;
  };
  if (power(0) < POWER) return null;
  let missed = 0;
  let detected = baseRate;
  while (detected - missed > TOLERANCE) {
    const fall = (missed + detected) / 2;
    if (power(baseRate - fall) >= POWER) detected = fall;
    else missed = fall;
  }
  return detected;
}

/**
 * The largest head count of `n` trials at which the 95% interval of the change from the base is
 * below 0, or -1 when there is none. The upper end of the interval rises with the head count, so a
 * binary search finds it.
 */
function firingLimit(base: Rate, n: number): number {
  let fires = -1;
  let holds = n + 1;
  while (holds - fires > 1) {
    const passes = Math.floor((fires + holds) / 2);
    if (rateDifference({ passes, n }, base).high < 0) fires = passes;
    else holds = passes;
  }
  return fires;
}

/** The chances of 0 to n passes of n independent trials that each pass with probability p. */
function* binomial(n: number, p: number): Generator<number> {
  if (p <= 0 || p >= 1) {
    const certain = p <= 0 ? 0 : n;
    for (let passes = 0; passes <= n; passes++) yield passes === certain ? 1 : 0;
    return;
  }
  // In logs, so that a large n does not underflow the first terms.
  const odds = Math.log(p) - Math.log1p(-p);
  let log = n * Math.log1p(-p);
  yield Math.exp(log);
  for (let passes = 1; passes <= n; passes++) {
    log += Math.log((n - passes + 1) / passes) + odds;
    yield Math.exp(log);
  }
}

type Counts = Pick<CaseRecord, 'passes' | 'failures'>;

/** A Fisher tail has too many possible tables for an interactive comparison. */
export class FisherLimitError extends Error {
  context?: string;

  constructor(base: Counts, head: Counts, terms: number) {
    super(
      `Fisher test has ${terms} terms (limit ${MAX_TERMS}); ` +
        `base ${base.passes} pass + ${base.failures} fail; ` +
        `head ${head.passes} pass + ${head.failures} fail`,
    );
    this.name = 'FisherLimitError';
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
  if (terms > MAX_TERMS) throw new FisherLimitError(base, head, terms);
  if (head.passes === most) return 1;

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
