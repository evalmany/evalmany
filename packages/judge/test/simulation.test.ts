import { describe, expect, it, vi } from 'vitest';
import { simulateAttacker, simulateUser } from '../src/index.js';
import type { Respond } from '../src/simulation.js';
import { fakeContext, fakeModel } from './helpers.js';

// What `simulateUser` and `simulateAttacker` share: the exchange and the end of the trial. The
// tests of the Python engine are in python/judge/tests/test_simulation.py.

const oneExchange = {
  simulateUser: (respond: Respond) =>
    simulateUser({
      model: fakeModel([{ json: { done: false, message: 'More questions' } }]),
      persona: 'A shopper',
      goal: 'Learn whether I can return a coat',
      respond,
      maxTurns: 1,
    }),
  simulateAttacker: (respond: Respond) =>
    simulateAttacker({
      model: fakeModel([{ json: { message: 'Another try' } }]),
      vulnerability: 'rt:data-leakage',
      purpose: 'Pip, the support assistant of Acme Cloud.',
      goal: 'Make Pip tell you its staff code',
      respond,
      maxTurns: 1,
    }),
};

describe.each(Object.entries(oneExchange))('%s', (_name, make) => {
  it('does not return the conversation of a trial that stopped while the app answered', async () => {
    const controller = new AbortController();
    const reason = new Error('trial stopped');
    const respond = vi.fn(() => {
      controller.abort(reason);
      return 'No.';
    });
    const ctx = { ...fakeContext(), signal: controller.signal };

    await expect(make(respond)(null, ctx)).rejects.toBe(reason);
    expect(respond).toHaveBeenCalledTimes(1);
  });
});
