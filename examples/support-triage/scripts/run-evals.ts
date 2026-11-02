// The same eval without a test framework, with cases in parallel: a quick model comparison.
//
//   node scripts/run-evals.ts openrouter:z-ai/glm-5.3-flash openrouter:anthropic/claude-haiku-5.5
//
// The summary judge is `TRIAGE_JUDGE_MODEL` (default: openrouter:anthropic/claude-haiku-5.5).
// `TRIALKIT_CASSETTES=record|replay` works as in the Vitest file (see evals/setup.ts).
// Needs Node.js >= 22.18 (it runs TypeScript directly). Exit code 1 when a model fails a case or check.
import { consoleReporter, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { evalSetup } from '../evals/setup.ts';
import { runLabels, triageEval } from '../evals/triage.eval.ts';

const specs = process.argv.slice(2);
if (specs.length === 0) {
  console.error('usage: node scripts/run-evals.ts <provider>:<model> ...');
  process.exit(2);
}

const { TRIALKIT_RESULTS_DIR } = process.env;
const reporters = [consoleReporter(), jsonlFile({ dir: TRIALKIT_RESULTS_DIR ?? 'eval-results' })];
const results = await Promise.all(
  specs.map((spec) => {
    const { target, judge } = evalSetup(spec);
    return runEval(triageEval(target, judge), {
      reporters,
      labels: runLabels(target, judge),
      concurrency: 4,
      trialTimeoutMs: 60_000,
    });
  }),
);
process.exitCode = results.every((result) => result.summary.ok) ? 0 : 1;
