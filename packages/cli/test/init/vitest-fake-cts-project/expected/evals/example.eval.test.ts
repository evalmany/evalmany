import { describeEval } from '@evalmany/vitest';
import { expect } from 'vitest';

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
      expect(await run('I was charged twice.')).toBe('billing');
    });
  },
);
