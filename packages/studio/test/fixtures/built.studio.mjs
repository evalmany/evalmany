import { defineEval } from '@trialkit/core';
import { studio } from '@trialkit/studio';

export default studio({
  eval: (config) =>
    defineEval({
      name: 'built fixture',
      dataset: { cases: [{ id: 'built-case', input: config.prompt }] },
      task: (input) => input,
      scorers: [{ name: 'check', version: '1', score: () => ({ value: 1, pass: true }) }],
    }),
  config: { load: () => ({ prompt: 'built config' }), save: () => {} },
});
