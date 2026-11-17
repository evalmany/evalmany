import { wilson } from '@trialkit/core';
import type { PairwiseCase, PairwiseCounts, PairwiseSummary } from '../read/types.js';
import { compareNames } from '../util.js';
import type { PairwiseComparison } from './types.js';

/** Summarize recognized verdicts in their recorded case order. Cases must not be empty. */
export function pairwiseSummary(
  name: string,
  version: string,
  cases: PairwiseCase[],
): PairwiseSummary {
  const counts: PairwiseCounts = {
    candidate: 0,
    baseline: 0,
    tie: 0,
    orderFlips: 0,
    orderReported: 0,
  };
  for (const item of cases) {
    counts.candidate += item.candidate;
    counts.baseline += item.baseline;
    counts.tie += item.tie;
    counts.orderFlips += item.orderFlips;
    counts.orderReported += item.orderReported;
  }
  const n = counts.candidate + counts.baseline + counts.tie;
  return {
    name,
    version,
    ...counts,
    n,
    candidateShare: (counts.candidate + counts.tie / 2) / n,
    notWorseRate: (counts.candidate + counts.tie) / n,
    notWorseInterval: wilson(counts.candidate + counts.tie, n),
    cases,
  };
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
    change: {
      candidate: b.candidate - a.candidate,
      baseline: b.baseline - a.baseline,
      tie: b.tie - a.tie,
      candidateShare: b.candidateShare - a.candidateShare,
      notWorseRate: b.notWorseRate - a.notWorseRate,
      orderFlips: b.orderFlips - a.orderFlips,
      orderReported: b.orderReported - a.orderReported,
    },
  };
}
