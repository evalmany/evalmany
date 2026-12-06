import type { CaseRecord, HistoryRun } from '../read/types.js';

export class CaseSampleError extends Error {}

type Sample = NonNullable<HistoryRun['sample']>;

export interface CaseScope {
  base: ReadonlyMap<string, CaseRecord>;
  head: ReadonlyMap<string, CaseRecord>;
  baseSize: number | undefined;
  headSize: number | undefined;
  sample?: Sample;
}

/** Compare the recorded sample, without having to infer selection from observed results. */
export function sampleScope(
  base: HistoryRun | undefined,
  head: HistoryRun | undefined,
  series: string,
): CaseScope {
  const before = reducedSample(base?.sample);
  const after = reducedSample(head?.sample);
  const reduced = after ?? before;
  const sample = reduced ?? head?.sample ?? base?.sample;
  if (
    before &&
    after &&
    base?.completed &&
    head?.completed &&
    (before.ids.length !== after.ids.length || before.ids.some((id, i) => id !== after.ids[i]))
  ) {
    throw new CaseSampleError(
      `cannot compare ${series}: different sampled case ids; use matching lists or run without sampling`,
    );
  }
  const cohort = reduced && new Set(reduced.ids);
  return {
    ...(sample !== undefined && { sample }),
    base: indexCases(base?.cases, cohort),
    head: indexCases(head?.cases, cohort),
    baseSize: base && (reduced ?? base.sample)?.ids.length,
    headSize: head && (reduced ?? head.sample)?.ids.length,
  };
}

function reducedSample(sample: Sample | undefined): Sample | undefined {
  return sample !== undefined && sample.ids.length < sample.total ? sample : undefined;
}

function indexCases(
  cases: readonly CaseRecord[] | undefined,
  ids: ReadonlySet<string> | undefined,
) {
  const index = new Map<string, CaseRecord>();
  for (const record of cases ?? []) {
    if (ids === undefined || ids.has(record.caseId)) index.set(record.caseId, record);
  }
  return index;
}
