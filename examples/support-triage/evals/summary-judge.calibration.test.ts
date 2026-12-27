// The judge must agree with the human labels in `summary-labels.json`.
import { calibrate } from '@evalmany/judge';
import { expect, test } from 'vitest';
import { describeDisagreements, labeledSummaries, MIN_AGREEMENT } from './calibration.ts';
import { calibrationJudge } from './setup.ts';
import { summaryJudge } from './triage.eval.ts';

// A replay takes milliseconds. A real run makes one judge call for each labeled summary, which takes
// longer than the default Vitest timeout of 5 s.
test('the summary judge agrees with the human labels', { timeout: 120_000 }, async () => {
  const { model, closeRecording } = calibrationJudge();
  const report = await calibrate(summaryJudge(model), labeledSummaries);
  await closeRecording?.();
  // A judge call that threw is not a disagreement: it is an infrastructure error, so fail on it first.
  expect(report.errors).toEqual([]);
  expect(
    report.agreement,
    `agreement ${report.agreement}, kappa ${report.kappa}; disagreements:\n${describeDisagreements(report.disagreements)}`,
  ).toBeGreaterThanOrEqual(MIN_AGREEMENT);
});

test('the disagreement text uses the judge label', () => {
  expect(
    describeDisagreements([
      { caseId: 'c1', human: true, judgeLabel: false, reason: 'missing detail' },
      { caseId: 'c2', human: false, judgeLabel: true },
    ]),
  ).toBe('c1: human pass, judge fail: missing detail\nc2: human fail, judge pass: (no reason)');
});
