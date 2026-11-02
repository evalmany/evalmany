// Component eval of the triage step: one Vitest suite per model.
//
//   pnpm test                       # includes the `replay` project: recorded replies, no network, no fees
//   pnpm record                     # real models and judge; writes evals/cassettes (paid; a person runs it)
//   TRIAGE_EVAL_MODELS=openrouter:z-ai/glm-5.3-flash,openrouter:anthropic/claude-haiku-5.5 pnpm eval   # real, paid
//   pnpm eval -t outage             # one case, on every model
//
// Without TRIAGE_EVAL_MODELS the file skips. `evals/setup.ts` explains TRIALKIT_CASSETTES.
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/vitest';
import { test } from 'vitest';
import { evalSetup } from './setup.ts';
import { runLabels, triageEval } from './triage.eval.ts';

const { TRIAGE_EVAL_MODELS, TRIALKIT_RESULTS_DIR } = process.env;
const models = (TRIAGE_EVAL_MODELS ?? '').split(',').filter(Boolean);
// One reporter for the file: it writes one file per run, `eval-results/support-triage.<run id>.jsonl`.
const results = jsonlFile({ dir: TRIALKIT_RESULTS_DIR ?? 'eval-results' });

if (models.length === 0) test.skip('support-triage: set TRIAGE_EVAL_MODELS to run the eval');

for (const spec of models) {
  const { target, judge } = evalSetup(spec);
  evalSuite(triageEval(target, judge), {
    name: `support-triage [${target.id}]`,
    reporters: [results],
    labels: runLabels(target, judge),
    trialTimeoutMs: 60_000,
  });
}
