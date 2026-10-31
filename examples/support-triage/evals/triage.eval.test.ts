// Component eval of the triage step: one Vitest suite per model.
//
//   pnpm test                       # includes the `replay` project: recorded replies, no model calls, no fees
//   TRIAGE_EVAL_MODELS=openrouter:z-ai/glm-5.3-flash,openrouter:anthropic/claude-haiku-5.5 pnpm eval   # real, paid
//   pnpm eval -t outage             # one case, on every model
//
// Without TRIAGE_EVAL_MODELS the file skips.
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/vitest';
import { test } from 'vitest';
import { modelFromEnv } from '../src/model.ts';
import { replayModel } from './replay.ts';
import { runLabels, triageEval } from './triage.eval.ts';

const models = (process.env.TRIAGE_EVAL_MODELS ?? '').split(',').filter(Boolean);
// One reporter for the file: it writes one file per run, `eval-results/support-triage.<run id>.jsonl`.
const results = jsonlFile({ dir: process.env.TRIALKIT_RESULTS_DIR ?? 'eval-results' });

if (models.length === 0) test.skip('support-triage: set TRIAGE_EVAL_MODELS to run the eval');

for (const spec of models) {
  const replay = spec.startsWith('replay:') ? replayModel(spec) : undefined;
  const target = replay ?? modelFromEnv(spec);
  evalSuite(triageEval(target), {
    name: `support-triage [${target.id}]`,
    reporters: [results],
    labels: { ...runLabels(target), ...(replay && { recordedPrompt: replay.recordedPrompt }) },
    trialTimeoutMs: 60_000,
  });
}
