import { type Rate, rateDifference } from '@trialkit/core';
import type { CaseRecord } from '../read/types.js';

/** The share of comparisons in which `detectableFall` detects its fall. */
const POWER = 0.8;
/** How close `detectableFall` comes to the smallest fall: 0.01 percentage points. */
const TOLERANCE = 1e-4;
/** A base count less likely than this does not change the power by a visible amount. */
const NEGLIGIBLE = 1e-12;

/**
 * The smallest fall of the trial pass rate, from the base rate, that the rate rule detects in 80% of
 * comparisons with these numbers of counted trials; null when not even a fall to 0 is detected that
 * often. The rule fires when the 95% interval of the change (`rateDifference`) is below 0. The
 * chance is exact under the model of independent trials: the base passes are binomial at the base
 * rate, and the head passes binomial at the lower rate. Trials that agree more than independent
 * ones (one case run several times, a shared cache) make the real smallest fall larger.
 */
export function detectableFall(base: Rate, head: Rate): number | null {
  const baseRate = base.passes / base.n;
  // The rule fires for a base count when the head count is at most the limit of that base count.
  const counts = binomial(base.n, baseRate).flatMap((weight, passes) =>
    weight < NEGLIGIBLE ? [] : [{ weight, limit: firingLimit({ passes, n: base.n }, head.n) }],
  );
  const power = (headRate: number): number => {
    const below = cumulative(binomial(head.n, headRate));
    return counts.reduce(
      (sum, { weight, limit }) => sum + (limit < 0 ? 0 : weight * (below[limit] ?? 1)),
      0,
    );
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
function binomial(n: number, p: number): number[] {
  if (p <= 0 || p >= 1) {
    const certain = p <= 0 ? 0 : n;
    return Array.from({ length: n + 1 }, (_, passes) => (passes === certain ? 1 : 0));
  }
  // In logs, so that a large n does not underflow the first terms.
  const odds = Math.log(p) - Math.log1p(-p);
  let log = n * Math.log1p(-p);
  const chances = [Math.exp(log)];
  for (let passes = 1; passes <= n; passes++) {
    log += Math.log((n - passes + 1) / passes) + odds;
    chances.push(Math.exp(log));
  }
  return chances;
}

/** The running sums of the chances: the chance of at most each count. */
function cumulative(chances: readonly number[]): number[] {
  const sums: number[] = [];
  let sum = 0;
  for (const chance of chances) {
    sum += chance;
    sums.push(sum);
  }
  return sums;
}

/**
 * The one-sided Fisher exact p-value of a fall of one case from the base run to the head run: given
 * the counted trials of each run and the passes of both, the chance that the head run has at most
 * its passes if one pass rate made all the trials. 3 of 3 passes in base and 0 of 3 in head give
 * 0.05, the smallest p of 3 trials a side.
 */
export function fallPValue(
  base: Pick<CaseRecord, 'passes' | 'failures'>,
  head: Pick<CaseRecord, 'passes' | 'failures'>,
): number {
  const headTrials = head.passes + head.failures;
  const passes = base.passes + head.passes;
  const failures = base.failures + head.failures;
  const fewest = Math.max(0, headTrials - failures);
  const most = Math.min(passes, headTrials);
  // The log of C(passes, k) * C(failures, headTrials - k) for k head passes, up to a constant.
  const logs = [0];
  let current = 0;
  let top = 0;
  for (let k = fewest + 1; k <= most; k++) {
    const ratio = ((passes - k + 1) * (headTrials - k + 1)) / (k * (failures - headTrials + k));
    current += Math.log(ratio);
    logs.push(current);
    if (current > top) top = current;
  }
  let tail = 0;
  let total = 0;
  let k = fewest;
  for (const log of logs) {
    const weight = Math.exp(log - top);
    total += weight;
    if (k <= head.passes) tail += weight;
    k++;
  }
  return tail / total;
}
