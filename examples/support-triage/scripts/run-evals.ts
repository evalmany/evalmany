// The same eval without a test framework, with cases in parallel: a quick model comparison.
//
//   node scripts/run-evals.ts openrouter:z-ai/glm-5.3-flash openrouter:anthropic/claude-haiku-5.5
//
// Needs Node.js >= 22.18 (it runs TypeScript directly). Exit code 1 when a model fails a case or check.
import { consoleReporter, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { runLabels, triageEval } from '../evals/triage.eval.ts';
import { modelFromEnv } from '../src/model.ts';

const specs = process.argv.slice(2);
if (specs.length === 0) {
  console.error('usage: node scripts/run-evals.ts <provider>:<model> ...');
  process.exit(2);
}

const reporters = [
  consoleReporter(),
  jsonlFile({ dir: process.env.TRIALKIT_RESULTS_DIR ?? 'eval-results' }),
];
const results = await Promise.all(
  specs.map((spec) => {
    const target = modelFromEnv(spec);
    return runEval(triageEval(target), {
      reporters,
      labels: runLabels(target),
      concurrency: 4,
      trialTimeoutMs: 60_000,
    });
  }),
);
process.exitCode = results.every((result) => result.summary.ok) ? 0 : 1;
