import type { CaseRecord, HistoryRun } from './types.js';

export class InvalidCaseEvidence extends Error {}

/** Refuse ambiguous results before narrowing the run to a comparison cohort. */
export function validateCaseEvidence(
  runId: string,
  cases: readonly CaseRecord[],
  sample: HistoryRun['sample'],
): void {
  const planned = sample && sample.ids.length === sample.total ? new Set(sample.ids) : undefined;
  const seen = new Set<string>();
  for (const { caseId } of cases) {
    if (seen.has(caseId)) {
      throw new InvalidCaseEvidence(
        `run ${JSON.stringify(runId)}: duplicate case result ${JSON.stringify(caseId)}`,
      );
    }
    if (planned && !planned.has(caseId)) {
      throw new InvalidCaseEvidence(
        `run ${JSON.stringify(runId)}: case result ${JSON.stringify(caseId)} is outside the no-drop sample`,
      );
    }
    seen.add(caseId);
  }
}
