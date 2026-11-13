import { studioDraft } from '@trialkit/studio/draft';
import { expect } from 'vitest';
import { describeEval } from '../../../../vitest/dist/esm/index.js';

const draft = studioDraft(process.env.TRIALKIT_STUDIO_DRAFT);
const config = draft?.config ?? { prompt: 'saved' };
if (config.mode === 'crash') throw new Error('fixture crash');
const original = [
  { id: 'a', input: 'one', expected: 'one' },
  { id: 'b', input: 'two', expected: 'two' },
];
const cases = config.mode === 'ignore' ? original : (draft?.cases ?? original);
describeEval(
  'test fixture',
  {
    task: (input, { addUsage }) => {
      // The budget of the run is 500 tokens: one trial reaches it in the mode that stops the run.
      addUsage({ outputTokens: config.mode === 'budget-stop' ? 600 : 1 });
      return `${config.prompt}:${input}`;
    },
    trials: 1,
    checks:
      config.mode === 'checks' ? [{ name: 'all', evaluate: () => ({ value: 1, pass: true }) }] : [],
    ...draft?.options,
    config,
  },
  (it) => {
    it.for(cases)('$id', async ({ input, expected }, { run }) => {
      const actual = await run(input);
      expect(actual).toBe(config.mode === 'fail' ? 'incorrect' : `${config.prompt}:${expected}`);
    });
    it('unselected', async ({ run }) => {
      await run('unselected');
    });
  },
);
