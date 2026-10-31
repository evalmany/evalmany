// Component eval of the triage step against real models: one Vitest suite per model.
//
//   TRIAGE_EVAL_MODELS=openrouter:z-ai/glm-5.3-flash,openrouter:anthropic/claude-haiku-5.5 pnpm eval
//   pnpm eval -t outage            # one case, on every model
//
// Without TRIAGE_EVAL_MODELS the file skips, so `vitest run` in CI makes no model calls.
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/vitest';
import { test } from 'vitest';
import { modelFromEnv } from '../src/model.ts';
import { runLabels, triageEval } from './triage.eval.ts';

const models = (process.env.TRIAGE_EVAL_MODELS ?? '').split(',').filter(Boolean);
// One reporter for the file: it writes one file per run, `eval-results/support-triage.<run id>.jsonl`.
const results = jsonlFile({ dir: process.env.TRIALKIT_RESULTS_DIR ?? 'eval-results' });

if (models.length === 0)
  test.skip('support-triage: set TRIAGE_EVAL_MODELS to run against real models');

for (const spec of models) {
  const target = modelFromEnv(spec);
  evalSuite(triageEval(target), {
    name: `support-triage [${target.id}]`,
    reporters: [results],
    labels: runLabels(target),
    trialTimeoutMs: 60_000,
  });
}
