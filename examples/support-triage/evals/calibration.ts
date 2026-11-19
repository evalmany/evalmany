// The calibration set of the summary judge: summaries that a person labeled, in the form that
// `calibrate` takes. The Vitest test and `scripts/calibrate.ts` both use it.
import type { Disagreement, LabeledOutput } from '@trialkit/judge';
import labels from './summary-labels.json' with { type: 'json' };
import { type Expected, tickets } from './triage.eval.ts';

/** The judge must agree with the human labels at least this often. */
export const MIN_AGREEMENT = 0.9;

/**
 * The labeled summaries, each with its ticket from the dataset. The case id of a labeled summary is
 * the id of its label, because one ticket has several summaries.
 */
export const labeledSummaries: LabeledOutput<string, { summary: string }, Expected>[] =
  labels.examples.map(({ id, ticket, summary, pass }) => {
    const evalCase = tickets.cases.find((c) => c.id === ticket);
    if (!evalCase) {
      throw new Error(
        `summary-labels.json: "${id}" names the ticket "${ticket}", not in the dataset`,
      );
    }
    return { evalCase: { ...evalCase, id }, output: { summary }, label: pass };
  });

/** One line for each case where judge and human differ: the label, both verdicts and the judge's reason. */
export function describeDisagreements(disagreements: readonly Disagreement[]): string {
  return disagreements
    .map(
      ({ caseId, human, judgeLabel, reason }) =>
        `${caseId}: human ${human ? 'pass' : 'fail'}, judge ${judgeLabel ? 'pass' : 'fail'}: ${reason ?? '(no reason)'}`,
    )
    .join('\n');
}
