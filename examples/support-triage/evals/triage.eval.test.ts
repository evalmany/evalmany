// One component-eval suite per model. Without `TRIAGE_EVAL_MODELS` the file skips.
import { jsonlFile } from '@evalmany/core/node';
import { evalSuite } from '@evalmany/vitest';
import { afterAll, test } from 'vitest';
import { evalSetup } from './setup.ts';
import { runLabels, triageEval } from './triage.eval.ts';

const { TRIAGE_EVAL_MODELS, EVALMANY_RESULTS_DIR } = process.env;
const models = (TRIAGE_EVAL_MODELS ?? '').split(',').filter(Boolean);
// One reporter for the file: it writes one file per run, `eval-results/support-triage.<run id>.jsonl`.
const results = jsonlFile({ dir: EVALMANY_RESULTS_DIR ?? 'eval-results' });

if (models.length === 0) test.skip('support-triage: set TRIAGE_EVAL_MODELS to run the eval');

for (const spec of models) {
  const { target, judge, closeRecording } = evalSetup(spec);
  if (closeRecording) afterAll(closeRecording);
  evalSuite(triageEval(target, judge), {
    name: `support-triage [${target.id}]`,
    reporters: [results],
    labels: runLabels(target, judge),
    trialTimeoutMs: 60_000,
  });
}
