import { defineEval } from '@trialkit/core';
import { studio } from '../../src/index.js';

export default studio({
  eval: (config: { prompt: string }) =>
    defineEval({
      name: 'browser fixture',
      dataset: { cases: [{ id: 'a', input: 'first' }] },
      task: async (input, { signal }) => {
        if (input === 'second') {
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        return `${config.prompt}:${input}`;
      },
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
    }),
  config: { load: () => ({ prompt: 'saved' }), save: () => {} },
  cases: {
    load: () => [
      { id: 'a', input: 'first' },
      { id: 'b', input: 'second' },
    ],
    save: () => {},
  },
});
