---

title: Introducing trialkit
date: 2026-11-01T12:00:00Z
draft: true
excerpt: LLM evals that run in the test runner you already use.
---

trialkit makes each eval case a test in Vitest, Jest, `node:test` or pytest. The body of the test runs as up to n trials, a verdict rule decides the case from them, and an error (a timeout, a 5xx) stays apart from a wrong answer. A reporter writes each run to a JSON Lines file, and the `trialkit` CLI turns those files into a trend report or a pull request gate. There is no hosted service, and no `@trialkit` package has runtime dependencies.

> Pre-release: nothing is on npm or PyPI yet, so the install commands work after the first release.

## What an eval looks like

```ts title="classify.eval.test.ts"
import { jsonlFile } from '@trialkit/core/node';
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/model-openai';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { client } from './openrouter.ts'; // an OpenAI client for OpenRouter
import { type Classification, classify } from './src/classify.ts'; // the app's code

const TASK_MODEL = 'deepseek/deepseek-v4.1-flash';
const JUDGE_MODEL = 'anthropic/claude-haiku-5.5';

// A free-text summary needs a reader, so a second model grades it.
const summary = rubricJudge({
  name: 'summary',
  model: openaiModel({ client, model: JUDGE_MODEL, id: `openrouter:${JUDGE_MODEL}` }),
  rubric:
    'One sentence. States the problem of the customer. Invents no fact: it adds nothing that the ticket does not say.',
  output: (classification: Classification) => classification.summary,
});

describeEval(
  'classify',
  {
    task: (ticket: string, { signal }) => classify(client, TASK_MODEL, ticket, signal),
    attempts: 3,
    verdict: 'majority',
    reporters: [jsonlFile({ dir: 'eval-results' })],
  },
  (it) => {
    it('double-charge', async ({ run }) => {
      expect(await run('I was charged twice.')).toMatchObject({ category: 'billing' });
    });
    it('crash', { tags: ['regression'] }, async ({ run }) => {
      expect(await run('I see an error on upload.')).toMatchObject({ category: 'bug' });
    });
    it('thanks', async ({ run }) => {
      expect(await run('Thanks, great product!')).toMatchObject({ category: 'other' });
    });
    it('summary-refund', async ({ run, score }) => {
      await score(summary, await run('I was charged $49 twice on March 3. Please refund one.'));
    });
    it('summary-upload', async ({ run, score }) => {
      await score(summary, await run('A PDF over 10 MB fails to upload. Smaller files work.'));
    });
  },
);
```

Each `it` is one case, and its body runs as up to three trials (`attempts: 3`). `run` calls the app, `expect` checks the category, and `score` gives the summary to the judge. This is the eval of [`examples/minimal`](https://github.com/lzehrung/trialkit/tree/main/examples/minimal), which also labels each run with its model. There, `pnpm test` replays a recording of the model calls, and Vitest prints the trial counts under each test:

```text title="pnpm test"
 ✓ classify.eval.test.ts > classify > double-charge 11ms

   ❯ trials
     ↳ 2/2 trials passed

 ✓ classify.eval.test.ts > classify > crash 2ms

   ❯ trials
     ↳ 2/2 trials passed

 ✓ classify.eval.test.ts > classify > thanks 2ms

   ❯ trials
     ↳ 2/2 trials passed

 ✓ classify.eval.test.ts > classify > summary-refund 3ms

   ❯ trials
     ↳ 2/2 trials passed

 ✓ classify.eval.test.ts > classify > summary-upload 2ms

   ❯ trials
     ↳ 2/2 trials passed


 Test Files  1 passed (1)
      Tests  5 passed (5)
```

A case stops when its verdict is certain, so a steady case shows `2/2`: two passes decide a majority of three. A flaky case that passed 2 of 3 trials shows `2/3`. A failed case lists the failed assertion of each trial. A trial that ended because the infrastructure failed (a timeout, a 503, a 401) counts as an error, not as a failure.

## Why trialkit

- **No second runner.** Evals are tests in Vitest 4 and 5, Jest 29 and 30, `node:test` and pytest 8 and 9, so they import your code with your config. The name filter of the runner runs one case (`vitest run -t crash`), and `vitest run --changed` runs an eval again when the code that it imports changes.
- **Verdicts from trials.** `attempts` and `verdict` run a case up to n times and decide it from the results. Early stop skips the trials that cannot change the verdict, and every case test shows its trial counts.
- **A 503 is not a wrong answer.** A failed assertion or score, and an error that your code throws (a `JSON.parse` error on the output of the model), fail a trial. A timeout, an HTTP error status (a 401, a 404, a 503), a network failure or a judge reply that does not parse ends it in `error`, never in `fail`, and pass rates leave it out.
- **No runtime dependencies.** No `@trialkit` package has a runtime dependency. The test runner, the model SDK and OpenTelemetry are peers, so your app keeps one copy of each.
- **Results are files.** A run is one JSON Lines file, in one format for TypeScript and Python. `trialkit report` draws pass rates over time with 95% intervals, and `trialkit compare --fail-on-regression` gates a pull request: a case tagged `regression` that flips fails it, and the flip of an untagged case does not fail it by itself.

## Start here

- [`examples/minimal`](https://github.com/lzehrung/trialkit/tree/main/examples/minimal): the eval above. `pnpm test` replays its recording with no key and no network; `TRIALKIT_LIVE=1` with `OPENROUTER_API_KEY` calls the real models.
- [Guide](/trialkit/guide/): unit tests, component evals, black-box evals, judges, trial policies, record and replay, and CI.
- [`examples/support-triage`](https://github.com/lzehrung/trialkit/tree/main/examples/support-triage): everything together: three models, a black-box eval of an HTTP service, a calibrated judge and a history of runs.
- [Python and pytest](/trialkit/reference/python/pytest/) · [Migrating](/trialkit/migrating/) from vitest-evals, promptfoo or a hand-written judge · [Design](/trialkit/design/) · [Contributing](/trialkit/contributing/)
