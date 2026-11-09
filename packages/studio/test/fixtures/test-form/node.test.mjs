import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { studioDraft } from '@trialkit/studio/draft';
import { describeEval } from '../../../../node-test/dist/esm/index.js';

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
    task: async (input, { addUsage, attach }) => {
      if (config.mode === 'line-limit') attach('large', 'x'.repeat(2 * 1024 * 1024));
      if (config.mode === 'event-limit') {
        const value = 'x'.repeat(1_900_000);
        for (let index = 0; index < 9; index++) attach(`large-${index}`, value);
      }
      if (config.mode === 'hang') {
        // Keep a genuinely hung runner alive so Stop must terminate its process tree.
        const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
        });
        console.error(`RUNNER_TASK_READY ${descendant.pid}`);
        await new Promise(() => setInterval(() => {}, 1000));
      }
      addUsage({ outputTokens: 1 });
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
      const failing = config.mode === 'fail' || config.mode === 'multiple-fail';
      assert.equal(actual, failing ? 'incorrect' : `${config.prompt}:${expected}`);
    });
    it('unselected', async ({ run }) => {
      await run('unselected');
    });
  },
);

if (config.mode === 'multiple-fail') {
  describeEval(
    'second fixture',
    {
      task: (input, { addUsage }) => {
        addUsage({ outputTokens: 1 });
        return input;
      },
      ...draft?.options,
      config,
    },
    (it) => {
      it('a', async ({ run }) => {
        await run('edited');
      });
    },
  );
}
