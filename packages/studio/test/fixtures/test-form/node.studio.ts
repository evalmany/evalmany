import { studio } from '@trialkit/studio';

export default studio({
  test: { runner: 'node-test', file: './node.test.mjs' },
  config: { load: () => ({ prompt: 'saved' }), save: () => {} },
  cases: {
    load: () => [
      { id: 'a', input: 'one', expected: 'one' },
      { id: 'b', input: 'two', expected: 'two' },
    ],
    save: () => {},
  },
  runOptions: () => ({ labels: { model: 'fixture' }, tokenBudget: 500 }),
});
