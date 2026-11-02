---

title: Introducing trialkit
date: 2026-11-01T12:00:00Z
draft: true
excerpt: LLM evals that tell noise from a regression, and an outage from a wrong answer.
---

trialkit makes each eval case a test in Vitest 4 and 5, Jest 29 and 30, `node:test` or pytest 8 and 9, and decides the case from repeated trials. Judges call models through the OpenAI SDK 6 and 7 or the AI SDK 6 and 7. Each run is a JSON Lines file, so the history and the pull request gate need no hosted service, and no trialkit package has a runtime dependency.

> Pre-release: nothing is on npm or PyPI yet, so the install commands work after the first release.

## What an eval looks like

```ts title="classify.eval.test.ts"
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/judge/openai';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { client } from './openrouter.ts'; // an OpenAI client for OpenRouter
import { type Classification, classify } from './src/classify.ts'; // the app's code

const TASK_MODEL = 'deepseek/deepseek-v4.1-flash';
const JUDGE_MODEL = 'anthropic/claude-haiku-5.5';

// A free-text summary needs a reader, so a second model grades it.
const summary = rubricJudge({
  name: 'summary',
  model: openaiModel({ client, model: JUDGE_MODEL }),
  rubric:
    'One sentence. States the problem of the customer. Invents no fact: it adds nothing that the ticket does not say.',
  output: (classification: Classification) => classification.summary,
  temperature: 0,
});

describeEval(
  'classify',
  {
    task: (ticket: string, { signal }) => classify(client, TASK_MODEL, ticket, signal),
    trials: 3,
    verdict: 'majority',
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

Each `it` is one case, and its body runs as up to three trials (`trials: 3`). `run` calls the app, `expect` checks the category, and `score` gives the summary to the judge. The run writes its record to `eval-results/`. This is the eval of [`examples/minimal`](https://github.com/lzehrung/trialkit/tree/main/examples/minimal), which also labels each run with its model. There, `pnpm test` replays a recording of the model calls, and the verbose reporter of Vitest prints the trial counts under each test:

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

A case stops when its verdict is certain, so a steady case shows `2/2`: two passes decide a majority of three. A flaky case that passed 2 of 3 trials shows `2/3`. A failed case lists the failed assertion of each trial.

## Why trialkit

- **Verdicts from trials.** A model can give different answers to one input, so `trials` and `verdict` run a case up to n times and decide it by a rule: `'all'`, `'majority'` or `{ atLeast: k }`. Early stop skips the trials that cannot change the verdict.
- **A 503 is not a wrong answer.** A timeout, an HTTP error status, a network failure, a failed judge call or a judge reply that does not parse ends a trial in `error`, and pass rates leave it out. A failed assertion or score, and any other thrown error (a `JSON.parse` error on the reply of the model), fail the trial.
- **A gate that knows noise.** `trialkit compare --fail-on-regression` fails a pull request for a case tagged `regression` that flips, a set check that gets worse, a case that now ends in `error`, or a drop of the trial pass rate whose whole 95% interval is below 0. The flip of an untagged case alone does not fail it. `trialkit report` draws the pass rates of the history with 95% intervals.

## Start here

- [`examples/minimal`](https://github.com/lzehrung/trialkit/tree/main/examples/minimal): the eval above. `pnpm test` replays its recording with no key and no network; `TRIALKIT_LIVE=1` with `OPENROUTER_API_KEY` calls the real models.
- [Guide](/trialkit/guide/): unit tests, component evals, black-box evals, judges, trial policies, record and replay, and CI. [`examples/support-triage`](https://github.com/lzehrung/trialkit/tree/main/examples/support-triage) has them all: three models, a black-box eval of an HTTP service, a calibrated judge and a history of runs.
- [Migrating](/trialkit/migrating/) from OpenAI Evals, which shuts down on 2026-11-30, or from vitest-evals, promptfoo or a hand-written judge · [Python and pytest](/trialkit/reference/python/pytest/) · [Design](/trialkit/design/) · [Contributing](/trialkit/contributing/)
