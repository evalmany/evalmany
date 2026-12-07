import { afterEach, beforeEach } from 'node:test';
import { setImmediate as checkpoint } from 'node:timers/promises';
import { withDefaults } from '@trialkit/node-test';
import { assertExpect, nativeCaseAbort, nativeConcurrency } from '../contract/definitions.ts';

const finished = new Set();
afterEach(async ({ fullName, name }) => {
  if (!fullName.startsWith('native concurrency > cases > ')) return;
  await checkpoint();
  finished.add(name);
});

nativeConcurrency(
  withDefaults({}).describeEval,
  (id, output) => assertExpect(output).toBe(id),
  finished,
);

const cancellation = new AbortController();
beforeEach((ctx) => {
  if (ctx.fullName === 'native case abort > cases > cancelled') {
    // Node gives hooks the test context but no API to abort one describe() child.
    Object.defineProperty(ctx, 'signal', { value: cancellation.signal });
  }
});
nativeCaseAbort(withDefaults({}).describeEval, () =>
  cancellation.abort(new Error('cancel one case')),
);
