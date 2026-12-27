import { setImmediate as checkpoint } from 'node:timers/promises';
import { describeEval, testExpect } from '@evalmany/vitest';
import { aroundEach, expect } from 'vitest';

const earlyExpect = Promise.withResolvers<void>();
aroundEach(async (run, ctx) => {
  if (ctx.task.name === 'snapshot') {
    ctx.expect.getState();
    earlyExpect.resolve();
  } else if (
    ctx.task.suite?.tasks.some(
      (task) => task.name === 'snapshot' && (task.mode === 'run' || task.mode === 'only'),
    )
  ) {
    // Neither test may initialize the file's snapshot state before this local expect exists.
    await earlyExpect.promise;
  }
  await run();
});

describeEval('native snapshot isolation', { concurrent: true, task: () => 'snapshot' }, (it) => {
  it('snapshot', async ({ run }) => {
    const output = await run(null);
    testExpect(expect)(output).toMatchInlineSnapshot('"snapshot"');
  });
  it('local assertion count', () => {
    testExpect(expect).assertions(1);
  });
  it('other case', async ({ run }) => {
    const output = await run(null);
    await checkpoint();
    testExpect(expect)(output).toBe('snapshot');
  });
});
