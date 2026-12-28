import type { CaseRecord, HistoryRun } from '../read/types.js';

export class CaseSampleError extends Error {}

type Sample = NonNullable<HistoryRun['sample']>;

/** The case results of a run that does not cover its dataset: a sample, a filter or a stop. */
export interface CaseCoverage {
  /** The case results in the run. */
  ran: number;
  /** The cases that the run planned: its sample, or else the dataset. */
  planned: number;
  /** The cases of the dataset. */
  total: number;
}

export function caseCoverage({ cases, dataset, sample }: HistoryRun): CaseCoverage | undefined {
  if (cases.length >= dataset.size) return undefined;
  return { ran: cases.length, planned: sample?.ids.length ?? dataset.size, total: dataset.size };
}

/** `1 of 4 cases ran`; for a sample, `sample of 2 of 4 cases`, and what of it ran when not all did. */
export function coverageText({ ran, planned, total }: CaseCoverage): string {
  if (planned === total) return `${ran} of ${total} cases ran`;
  const sample = `sample of ${planned} of ${total} cases`;
  return ran < planned ? `${ran} of ${planned} cases ran, ${sample}` : sample;
}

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
