import assert from 'node:assert/strict';
import { studioDraft } from '@evalmany/studio/draft';
import { describeEval } from '../../../../node-test/dist/esm/index.js';

const draft = studioDraft(process.env.EVALMANY_STUDIO_DRAFT);
const config = draft?.config ?? { changed: false };
describeEval(
  'discovered identity',
  {
    task: (input) => {
      input.steps.push('done');
      return input;
    },
    ...draft?.options,
    config,
  },
  (it) => {
    it('assertion-only', () => assert.equal(1, 1));
    it('mutating', async ({ run }) => {
      await run({ steps: config.changed ? ['changed'] : [] });
    });
  },
);
