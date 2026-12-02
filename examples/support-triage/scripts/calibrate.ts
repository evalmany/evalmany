// Prints agreement, kappa, and each disagreement. Exit code 1 when agreement is below 0.9 or a judge call failed.
import { calibrate } from '@trialkit/judge';
import { describeDisagreements, labeledSummaries, MIN_AGREEMENT } from '../evals/calibration.ts';
import { calibrationJudge } from '../evals/setup.ts';
import { summaryJudge } from '../evals/triage.eval.ts';

const { model, closeRecording } = calibrationJudge();
const report = await calibrate(summaryJudge(model), labeledSummaries);
await closeRecording?.();

const { n, agreement, kappa, usage } = report;
console.log(`Judge ${model.id} on ${labeledSummaries.length} labeled summaries`);
console.log(`Judged: ${n}; judge errors: ${report.errors.length}`);
console.log(
  `Agreement: ${agreement.toFixed(3)} (${Math.round(agreement * n)} of ${n}); needs at least ${MIN_AGREEMENT}`,
);
console.log(`Cohen's kappa: ${Number.isNaN(kappa) ? 'not defined' : kappa.toFixed(3)}`);
console.log(`Tokens: ${usage.inputTokens} in, ${usage.outputTokens} out`);
console.log('Confusion (rows: human, columns: judge; true = pass):');
console.table(report.confusion);
if (report.disagreements.length > 0) {
  console.log(`Disagreements:\n${describeDisagreements(report.disagreements)}`);
}
for (const { caseId, message } of report.errors) console.log(`Error in ${caseId}: ${message}`);

process.exitCode = report.errors.length === 0 && agreement >= MIN_AGREEMENT ? 0 : 1;
