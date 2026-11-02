// Black-box eval of the triage service: each ticket goes through the HTTP interface, as the client
// of a user sends it. The dataset and the scorers are those of the component eval.
//
//   pnpm test                                    # the `replay` project: the service runs in this
//                                                # process, on recorded model replies. No fees.
//   TRIAGE_URL=https://triage.example.com pnpm blackbox
//                                                # a real environment. The judge runs here and costs money.
//   TRIAGE_EVAL_MODELS=openrouter:z-ai/glm-5.3-flash pnpm blackbox
//                                                # the service in this process, on a real model (paid)
//
// `TRIAGE_URL` picks the environment. Without it, this file starts the service in this process on a
// free port, once for each model in `TRIAGE_EVAL_MODELS`. Without both, the file skips.
// `evals/setup.ts` explains `TRIALKIT_CASSETTES`.
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/vitest';
import { afterAll, test } from 'vitest';
import { startTriageServer } from '../src/server.ts';
import { evalSetup, liveJudge } from './setup.ts';
import { blackboxEval, connect } from './triage.blackbox.ts';
import { ciLabels, runLabels } from './triage.eval.ts';

const { TRIAGE_URL: url, TRIAGE_EVAL_MODELS, TRIALKIT_RESULTS_DIR } = process.env;
const models = (TRIAGE_EVAL_MODELS ?? '').split(',').filter(Boolean);
// One reporter for the file: it writes one file per run, `eval-results/support-triage-blackbox.<run id>.jsonl`.
const results = jsonlFile({ dir: TRIALKIT_RESULTS_DIR ?? 'eval-results' });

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
    const { target, judge } = evalSetup(spec);
    const service = await startTriageServer(target);
    afterAll(() => service.close());
    evalSuite(blackboxEval(connect(service.url), judge), {
      ...options,
      name: `support-triage-blackbox [${target.id}]`,
      labels: { ...runLabels(target, judge), target: 'in-process' },
    });
  }
}
