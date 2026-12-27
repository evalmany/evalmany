// The same eval as the Vitest file, cases in parallel. Exit code 1 when a model fails a case or a check.
import { consoleReporter, runEval } from '@evalmany/core';
import { jsonlFile } from '@evalmany/core/node';
import { evalSetup } from '../evals/setup.ts';
import { runLabels, triageEval } from '../evals/triage.eval.ts';

const specs = process.argv.slice(2);
if (specs.length === 0) {
  console.error('usage: node scripts/run-evals.ts <provider>:<model> ...');
  process.exit(2);
}

const { EVALMANY_RESULTS_DIR } = process.env;
const reporters = [consoleReporter(), jsonlFile({ dir: EVALMANY_RESULTS_DIR ?? 'eval-results' })];
const results = await Promise.all(
  specs.map(async (spec) => {
    const { target, judge, closeRecording } = evalSetup(spec);
    const result = await runEval(triageEval(target, judge), {
      reporters,
      labels: runLabels(target, judge),
      concurrency: 4,
      trialTimeoutMs: 60_000,
    });
    await closeRecording?.();
    return result;
  }),
);
process.exitCode = results.every((result) => result.summary.ok) ? 0 : 1;
