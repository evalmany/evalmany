const { describeEval }: typeof import('@evalmany/node-test') = require('@evalmany/node-test');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');

// Replace this fake with the function that your app evaluates.
const replies = ['billing', 'billing', 'billing'];
let next = 0;
function classify(ticket: string, signal: AbortSignal) {
  void ticket;
  void signal;
  return replies[next++ % replies.length] ?? 'billing';
}

describeEval(
  'example',
  {
    task: (ticket: string, { signal }) => classify(ticket, signal),
    trials: 3,
    verdict: 'majority',
    earlyStop: false,
    labels: { model: 'fake:example' },
  },
  (it) => {
    it('routes-billing', { tags: ['regression'] }, async ({ run }) => {
      assert.equal(await run('I was charged twice.'), 'billing');
    });
  },
);
