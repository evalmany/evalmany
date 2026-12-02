// `pnpm test` replays cassette.json: no network, no key, no fee. README.md shows the other modes.
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/judge/openai';
import { describeEval } from '@trialkit/vitest';
import { afterAll, expect } from 'vitest';
import { client, closeRecording, replaying } from './openrouter.ts';
import { type Classification, classify } from './src/classify.ts';

if (closeRecording) afterAll(closeRecording);

const TASK_MODEL = 'z-ai/glm-5.3-flash';
const JUDGE_MODEL = 'anthropic/claude-haiku-5.5';

// Only a reader can grade a free-text summary, so a second model does it.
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
    labels: { model: replaying ? `replay:${TASK_MODEL}` : TASK_MODEL },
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
