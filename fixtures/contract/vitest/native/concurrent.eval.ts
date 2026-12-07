import { setImmediate as checkpoint } from 'node:timers/promises';
import { describeEval, evalMatchers, testExpect, withDefaults } from '@trialkit/vitest';
import { afterEach, expect } from 'vitest';
import { nativeConcurrency } from '../../definitions.js';

declare module 'vitest' {
  interface Matchers<R extends void | Promise<void>, T = unknown> {
    fromCase(expected: string): R;
    toPass(scorer: {
      name: string;
      version: string;
      score: () => { value: number; pass: boolean };
    }): Promise<void>;
  }
}

expect.extend(evalMatchers);
const finished = new Set<string>();
afterEach(async (ctx) => {
  if (ctx.task.suite?.name !== 'native concurrency') return;
  await checkpoint();
  finished.add(ctx.task.name);
});

nativeConcurrency(
  withDefaults({}).describeEval,
  async (id, output) => {
    const local = testExpect(expect);
    local(local.getState().currentTestName).toMatch(new RegExp(` ${id}$`));
    local(output).toBe(id);
    await local(output).toPass({ name: id, version: '1', score: () => ({ value: 1, pass: true }) });
  },
  finished,
);

expect.extend({
  fromCase(received: unknown, expected: string) {
    return { pass: received === expected, message: () => 'value came from the wrong case' };
  },
});

const sibling = Promise.withResolvers<void>();
const checked = Promise.withResolvers<void>();
describeEval(
  'native asymmetric matcher',
  { concurrent: true, task: () => 'second', reporters: [] },
  (it) => {
    it('first', async ({ run }) => {
      await sibling.promise;
      try {
        const local = testExpect(expect);
        const output = await run(null);
        local(() => local(output).toEqual(local.fromCase('first'))).toThrow();
      } finally {
        checked.resolve();
      }
    });
    it('second', async ({ run }) => {
      sibling.resolve();
      await checked.promise;
      const local = testExpect(expect);
      local(await run(null)).toEqual(local.fromCase('second'));
    });
  },
);
