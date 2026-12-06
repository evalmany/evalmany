import { sha256Sync } from './sha256-sync.js';
import type { EvalCase, SampleOptions } from './types.js';

interface Candidate {
  id: string;
  digest: string;
}

interface ExtraSlot {
  id: string;
  size: bigint;
  slot: bigint;
  stratum: number;
}

/** Apply the case sampling contract in spec/sampling.md. Keep input order in the result. */
function selectCases<I, E>(
  rows: readonly EvalCase<I, E>[],
  rule: SampleOptions | undefined,
): readonly EvalCase<I, E>[] {
  if (rule === undefined || rows.length <= rule.cases) return rows;
  const strata = new Map<string, Candidate[]>();
  for (const { id, tags } of rows) {
    const key = tags?.length ? JSON.stringify([...new Set(tags)].sort()) : '[]';
    const candidate = { id, digest: sha256Sync(`${rule.seed}\n${id}`) };
    const group = strata.get(key);
    if (group === undefined) strata.set(key, [candidate]);
    else group.push(candidate);
  }
  const groups = [...strata.values()];
  for (const group of groups) group.sort(byRank);
  groups.sort(([a], [b]) => byRank(a as Candidate, b as Candidate));
  const selected = new Set<string>();
  for (const group of groups) {
    selected.add((group[0] as Candidate).id);
    if (selected.size === rule.cases) break;
  }
  if (selected.size < rule.cases) selectExtras(groups, selected, rule.cases - selected.size);
  return rows.filter(({ id }) => selected.has(id));
}

function byRank(a: Candidate, b: Candidate): number {
  if (a.digest !== b.digest) return a.digest < b.digest ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function selectExtras(groups: readonly Candidate[][], selected: Set<string>, count: number): void {
  const extras: ExtraSlot[] = [];
  for (const [stratum, rows] of groups.entries()) {
    const size = BigInt(rows.length);
    for (let slot = 1; slot < rows.length && slot <= count; slot++) {
      extras.push({ id: (rows[slot] as Candidate).id, size, slot: BigInt(slot), stratum });
    }
  }
  extras.sort((a, b) => {
    const difference = b.size * a.slot - a.size * b.slot;
    if (difference === 0n) return a.stratum - b.stratum;
    return difference > 0n ? 1 : -1;
  });
  for (let i = 0; i < count; i++) selected.add((extras[i] as ExtraSlot).id);
}

export interface CasePlan<I, E> {
  datasetCases: readonly EvalCase<I, E>[];
  cases: readonly EvalCase<I, E>[];
  caseById(id: string): EvalCase<I, E> | undefined;
}

/** Use the same rows for suite collection, scheduling, and checks. Retain the full dataset identity. */
export function casePlan<I, E>(
  datasetCases: readonly EvalCase<I, E>[],
  caseById: CasePlan<I, E>['caseById'],
  sample: SampleOptions | undefined,
): CasePlan<I, E> {
  const cases = selectCases(datasetCases, sample);
  if (cases === datasetCases) return { datasetCases, cases, caseById };
  const byId = new Map<string, EvalCase<I, E>>();
  for (const row of cases) byId.set(row.id, row);
  return { datasetCases, cases: Object.freeze(cases), caseById: (id) => byId.get(id) };
}
