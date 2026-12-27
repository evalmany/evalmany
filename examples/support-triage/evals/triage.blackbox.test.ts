// `TRIAGE_URL` selects a running service. Without it, this file starts the service on a free port
// for each model in `TRIAGE_EVAL_MODELS`. Without both, the file skips.
import { jsonlFile } from '@evalmany/core/node';
import { evalSuite } from '@evalmany/vitest';
import { afterAll, test } from 'vitest';
import { startTriageServer } from '../src/server.ts';
import { evalSetup, liveJudge } from './setup.ts';
import { blackboxEval, connect } from './triage.blackbox.ts';
import { ciLabels, runLabels } from './triage.eval.ts';

const { TRIAGE_URL: url, TRIAGE_EVAL_MODELS, EVALMANY_RESULTS_DIR } = process.env;
const models = (TRIAGE_EVAL_MODELS ?? '').split(',').filter(Boolean);
// One reporter for the file: it writes one file per run, `eval-results/support-triage-blackbox.<run id>.jsonl`.
const results = jsonlFile({ dir: EVALMANY_RESULTS_DIR ?? 'eval-results' });

// A skipped case, because the service did not pass its setup, must fail the run.
const options = { reporters: [results], trialTimeoutMs: 60_000, partialChecks: 'fail' } as const;

if (url) {
  // The service is not ours: its model and its prompt are not known here, so the labels name the
  // environment instead. The judge makes live calls.
  const service = connect(url);
  const { origin } = new URL(service.url);
  const judge = liveJudge();
  // When the setup fails, each case skips with the reason, and `partialChecks` fails the run. The
  // default reporter of Vitest shows no skip reason, so this test puts the reason in the output.
  test(`setup: ${origin} is ready`, async () => {
    const problem = await service.ready();
    if (problem) throw new Error(problem);
  });
  evalSuite(blackboxEval(service, judge), {
    ...options,
    name: `support-triage-blackbox [${origin}]`,
    labels: { target: origin, judge: judge.id, ...ciLabels() },
  });
} else if (models.length === 0) {
  test.skip('support-triage-blackbox: set TRIAGE_URL or TRIAGE_EVAL_MODELS to run the eval');
} else {
  for (const spec of models) {
    const { target, judge, closeRecording } = evalSetup(spec);
    const service = await startTriageServer(target);
    afterAll(() => service.close());
    if (closeRecording) afterAll(closeRecording);
    evalSuite(blackboxEval(connect(service.url), judge), {
      ...options,
      name: `support-triage-blackbox [${target.id}]`,
      labels: { ...runLabels(target, judge), target: 'in-process' },
    });
  }
}
