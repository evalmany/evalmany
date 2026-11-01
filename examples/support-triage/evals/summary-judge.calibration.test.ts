// Calibration of the summary judge: it must agree with the human labels in `summary-labels.json`.
//
//   pnpm test      # the `replay` project: the recorded judge replies, no network, no fees
//   pnpm record    # the same test with real judge calls; it records them again
//
// `scripts/calibrate.ts` runs the same check and prints agreement, kappa and the confusion matrix.
import { calibrate } from '@trialkit/judge';
import { expect, test } from 'vitest';
import { describeDisagreements, labeledSummaries, MIN_AGREEMENT } from './calibration.ts';
import { calibrationJudge } from './setup.ts';
import { summaryJudge } from './triage.eval.ts';

// A replay takes milliseconds. A real run makes one judge call for each labeled summary, which takes
// longer than the default Vitest timeout of 5 s.
test('the summary judge agrees with the human labels', { timeout: 120_000 }, async () => {
  const report = await calibrate(summaryJudge(calibrationJudge()), labeledSummaries);
  // A judge call that threw is not a disagreement: it is an infrastructure error, so fail on it first.
  expect(report.errors).toEqual([]);
  expect(
    report.agreement,
    `agreement ${report.agreement}, kappa ${report.kappa}; disagreements:\n${describeDisagreements(report.disagreements)}`,
  ).toBeGreaterThanOrEqual(MIN_AGREEMENT);
});
