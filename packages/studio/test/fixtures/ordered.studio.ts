import { defineEval } from '@evalmany/core';
import { studio } from '../../src/index.js';

export default studio({
  eval: (config: { z: number; a: number }) =>
    defineEval({
      name: 'ordered',
      dataset: { cases: [{ id: 'one', input: 'value' }] },
      task: () => Object.keys(config).join(','),
      scorers: [{ name: 'fake', version: '1', score: () => ({ value: 1, pass: true }) }],
    }),
  config: { load: () => ({ z: 1, a: 2 }), save: () => {} },
});
