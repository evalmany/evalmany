import { studio } from '@evalmany/studio';

// The runner of node.test.mjs hangs in its setup in this mode, before it records RunStarted.
export default studio({
  test: { runner: 'node-test', file: './node.test.mjs' },
  config: { load: () => ({ prompt: 'saved', mode: 'setup-hang' }), save: () => {} },
  cases: { load: () => [{ id: 'a', input: 'one', expected: 'one' }] },
  runOptions: () => ({ runTimeoutMs: 200 }),
});
