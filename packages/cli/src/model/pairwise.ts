import { type Interval, wilson } from '@evalmany/core';
import { scoreInterval } from '@evalmany/core/util';
import type { PairwiseCase, PairwiseCounts, PairwiseSummary } from '../read/types.js';
import { compareNames } from '../util.js';
import { addCounts, sumCounts } from './counts.js';
import type { PairwiseComparison } from './types.js';

/**
 * Summarize recognized verdicts in their recorded case order. Cases must not be empty. The
 * not-worse rate counts only verdicts with recorded agreement between the two orders.
 */
export function pairwiseSummary(
  name: string,
  version: string,
  cases: PairwiseCase[],
): PairwiseSummary {
  const scorer = JSON.stringify(`${name}@${version}`);
  const total = (field: keyof PairwiseCounts) =>
    sumCounts(`${field} of scorer ${scorer}`, cases, (item) => item[field]);
  const verdicts = (item: PairwiseCase) =>
    addCounts(
      `verdicts of case ${JSON.stringify(item.caseId)}`,
      item.candidate,
      item.baseline,
      item.tie,
    );
  const counts: PairwiseCounts = {
    candidate: total('candidate'),
    baseline: total('baseline'),
    tie: total('tie'),
    orderFlips: total('orderFlips'),
    orderReported: total('orderReported'),
    agreedNotWorse: total('agreedNotWorse'),
  };
  const n = sumCounts(`verdicts of scorer ${scorer}`, cases, verdicts);
  const agreed = counts.orderReported - counts.orderFlips;
  return {
    name,
    version,
    ...counts,
    n,
    candidateShare: (counts.candidate + counts.tie / 2) / n,
    candidateShareInterval: caseInterval(
      cases.map((item) => ({ value: item.candidate + item.tie / 2, n: verdicts(item) })),
    ),
    notWorseRate: agreed === 0 ? null : counts.agreedNotWorse / agreed,
    notWorseInterval: caseInterval(
      cases.map((item) => ({
        value: item.agreedNotWorse,
        n: item.orderReported - item.orderFlips,
      })),
    ),
    orderFlipRate: counts.orderReported === 0 ? null : counts.orderFlips / counts.orderReported,
    orderFlipInterval: caseInterval(
      cases.map((item) => ({ value: item.orderFlips, n: item.orderReported })),
    ),
    cases,
  };
}

/**
 * A nominal 95% score interval for the pooled rate. The effective sample size is at most the
 * weighted number of independent cases, (sum n)^2 / sum(n^2); observed between-case variance can
 * reduce it further. This keeps uncertainty when every case has the same result, and accounts for
 * unequal numbers of trials per case. Coverage is approximate, not guaranteed. A value is a sum
 * of scores from 0 to 1, such as a tie as half a win. No counted trials gives 0 to 1.
 */
export function caseInterval(cases: readonly { value: number; n: number }[]): Interval {
  const counted = cases.filter(({ n }) => n > 0);
  const trials = sumCounts('counted verdicts', counted, ({ n }) => n);
  if (trials === 0) return wilson(0, 0);
  const rate = counted.reduce((sum, { value }) => sum + value, 0) / trials;
  const caseWeights = counted.reduce((sum, { n }) => sum + n * n, 0);
  const effectiveCases = trials ** 2 / caseWeights;
  const independent = (rate * (1 - rate)) / trials;
  const cluster = counted.length;
  if (cluster < 2 || independent === 0) return scoreInterval(rate, effectiveCases);
  const spread = counted.reduce((sum, { value, n }) => sum + (value - rate * n) ** 2, 0);
  const between = ((cluster / (cluster - 1)) * spread) / trials ** 2;
  return scoreInterval(rate, Math.min(effectiveCases, trials / Math.max(1, between / independent)));
}

/** Pair scorers and use only cases that both runs scored and that have the same input. */
export function comparePairwise(
  base: readonly PairwiseSummary[],
  head: readonly PairwiseSummary[],
  caseIds: ReadonlySet<string>,
): PairwiseComparison[] {
  const key = ({ name, version }: PairwiseSummary) => JSON.stringify([name, version]);
  const baseByScorer = new Map(base.map((item) => [key(item), item]));
  const headByScorer = new Map(head.map((item) => [key(item), item]));
  const keys = new Set([...baseByScorer.keys(), ...headByScorer.keys()]);
  return [...keys]
    .map((id) => compareScorer(baseByScorer.get(id), headByScorer.get(id), caseIds))
    .sort((a, b) => compareNames(a.name, b.name) || compareNames(a.version, b.version));
}

function compareScorer(
  base: PairwiseSummary | undefined,
  head: PairwiseSummary | undefined,
  caseIds: ReadonlySet<string>,
): PairwiseComparison {
  const scorer = base ?? head;
  if (!scorer) throw new Error('pairwise scorer is missing');
  const { name, version } = scorer;
  const headCases = new Map(head?.cases.map((item) => [item.caseId, item]));
  const before = (base?.cases ?? []).filter(
    (item) => caseIds.has(item.caseId) && headCases.has(item.caseId),
  );
  const after = before
    .map((item) => headCases.get(item.caseId))
    .filter((item): item is PairwiseCase => item !== undefined);
  const baseExcluded = (base?.cases.length ?? 0) - before.length;
  const headExcluded = (head?.cases.length ?? 0) - after.length;
  if (!(base && head) || before.length === 0) {
    return {
      name,
      version,
      base: base ?? null,
      head: head ?? null,
      comparedCases: 0,
      baseExcluded,
      headExcluded,
      change: null,
      reason:
        base && head ? 'no shared scored cases with the same input' : 'scorer absent on one side',
    };
  }
  const a = pairwiseSummary(name, version, before);
  const b = pairwiseSummary(name, version, after);
  return {
    name,
    version,
    base: a,
    head: b,
    comparedCases: before.length,
    baseExcluded,
    headExcluded,
    change: pairwiseChange(a, b),
  };
}

function pairwiseChange(a: PairwiseSummary, b: PairwiseSummary): PairwiseComparison['change'] {
  return {
    candidate: b.candidate - a.candidate,
    baseline: b.baseline - a.baseline,
    tie: b.tie - a.tie,
    candidateShare: b.candidateShare - a.candidateShare,
    notWorseRate:
      a.notWorseRate === null || b.notWorseRate === null ? null : b.notWorseRate - a.notWorseRate,
    orderFlipRate:
      a.orderFlipRate === null || b.orderFlipRate === null
        ? null
        : b.orderFlipRate - a.orderFlipRate,
    orderFlips: b.orderFlips - a.orderFlips,
    orderReported: b.orderReported - a.orderReported,
  };
}
