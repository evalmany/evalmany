const { describeEval } = require('@evalmany/jest');
const { expect } = require('@jest/globals');

// Replace this fake with the function that your app evaluates.
const replies = ['billing', 'billing', 'billing'];
let next = 0;
function classify(ticket, signal) {
  void ticket;
  void signal;
  return replies[next++ % replies.length] ?? 'billing';
}

describeEval(
  'example',
  {
    task: (ticket, { signal }) => classify(ticket, signal),
    trials: 3,
    verdict: 'majority',
    earlyStop: false,
    labels: { model: 'fake:example' },
  },
  (it) => {
    it('routes-billing', { tags: ['regression'] }, async ({ run }) => {
      expect(await run('I was charged twice.')).toBe('billing');
    });
  },
);
