import { defineEval } from '@trialkit/core';
import { studio } from '../../src/index.js';

console.log('import console output');
process.stdout.write('import direct output\n');
// The child must exit even when app code leaves a handle open.
setInterval(() => {}, 60_000);

export default studio({
  eval: (config: { prompt: string }) =>
    defineEval({
      name: 'read only',
      dataset: { cases: [{ id: 'own', input: config.prompt, expected: 'yes', tags: ['fixed'] }] },
      task: (input) => input,
      scorers: [{ name: 'checks', version: '1', score: () => ({ value: 1, pass: true }) }],
    }),
  config: { load: () => ({ prompt: 'saved' }), save: () => {} },
});
