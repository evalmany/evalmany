---

title: Introducing trialkit
description: Primitives for testing LLM code in Vitest, Jest, node:test or pytest, with no extra dependencies and no platform.
date: 2026-11-01T12:00:00Z
draft: true
excerpt: Primitives for testing LLM code. No extra dependencies. No platform.
---

trialkit adds what a test runner lacks for code that answers differently on each run: repeated trials with a pass rule, an `error` outcome for outages, scorers and LLM judges, and results as JSON Lines files. Use it in Vitest, Jest, `node:test` or pytest, with your own model client.

> Pre-release: nothing is on npm or PyPI yet. The install commands work after the first release.

## What an eval looks like

```ts title="classify.eval.test.ts"
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/judge/openai';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { client } from './openrouter.ts'; // an OpenAI client for OpenRouter
import { type Classification, classify } from './src/classify.ts'; // the app's code

const TASK_MODEL = 'z-ai/glm-5.3-flash';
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

Each `it` is one case, and its body runs as up to three trials. `run` calls your app, `expect` checks the category, and `score` asks the judge about the summary. This is the eval of [`examples/minimal`](https://github.com/lzehrung/trialkit/tree/main/examples/minimal). There, `pnpm test` replays recorded model calls, and the verbose reporter of Vitest prints the trial counts:

```text title="pnpm test"
 ✓ classify.eval.test.ts > classify > double-charge 12ms

   ❯ trials
     ↳ 2/2 trials passed

 ✓ classify.eval.test.ts > classify > crash 3ms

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

A case stops as soon as its verdict is certain. Two passes decide a majority of three, so a steady case shows `2/2`. A flaky case that passed 2 of 3 trials shows `2/3`. A failed case lists the failed assertion of each trial.

## Why trialkit

- **Verdicts from trials.** A model can answer one input in different ways. `trials` and `verdict` run a case up to n times and decide it by a rule: `'all'`, `'majority'` or `{ atLeast: k }`. Trials that cannot change the verdict do not run.
- **A 503 is not a wrong answer.** A timeout, an HTTP error status, a network failure, a failed judge call or an unreadable judge reply ends the trial in `error`, and pass rates leave it out. A failed assertion fails the trial, and so does any other throw, such as a `JSON.parse` error on the model's reply.
- **A gate that knows noise.** `trialkit compare --fail-on-regression` fails a pull request when a case tagged `regression` flips, a set check gets worse, a case that had a verdict now ends in `error`, or the whole 95% interval of the change in the trial pass rate is below 0. On its own, the flip of an untagged case does not fail it.

## Start here

- [`examples/minimal`](https://github.com/lzehrung/trialkit/tree/main/examples/minimal): the eval above. `pnpm test` replays its recording with no key and no network. `TRIALKIT_LIVE=1` with `OPENROUTER_API_KEY` calls the real models.
- [`examples/compare-models`](https://github.com/lzehrung/trialkit/tree/main/examples/compare-models): one eval on two similarly priced models, and a test of a model router (`typesafe/jev-router`) against a fixed model. Each has a history of runs and a report.
- [`examples/config-from-db`](https://github.com/lzehrung/trialkit/tree/main/examples/config-from-db): gate a config that lives in a database. `pnpm promote candidate` runs the eval on production and on a candidate, and `trialkit compare` decides.
- [Guide](/trialkit/guide/): unit tests, component evals, black-box evals, judges, trial policies, record and replay, and CI.
- [`examples/support-triage`](https://github.com/lzehrung/trialkit/tree/main/examples/support-triage): the whole guide in one app, with a model comparison, a black-box eval of an HTTP service, a calibrated judge and a history of runs.
- [Migrating](/trialkit/migrating/) from OpenAI Evals (it shuts down on 2026-11-30), vitest-evals, promptfoo or a hand-written judge.
- [Python and pytest](/trialkit/reference/python/pytest/) · [Design](/trialkit/design/) · [Contributing](/trialkit/contributing/)
