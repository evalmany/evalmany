import { studio } from '@evalmany/studio';

export default studio({
  test: { runner: 'node-test', file: './node.test.mjs' },
  config: { load: () => ({ prompt: 'saved', mode: 'hang' }), save: () => {} },
  cases: { load: () => [{ id: 'a', input: 'one', expected: 'one' }] },
});
