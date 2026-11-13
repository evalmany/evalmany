import { type StudioRunOptions, studio } from '@trialkit/studio';

export default studio({
  test: { runner: 'node-test', file: './node.test.mjs' },
  config: { load: () => ({ prompt: 'saved' }), save: () => {} },
  cases: { load: () => [{ id: 'a', input: 'one' }] },
  runOptions: (config) =>
    'nullOptions' in config
      ? ({
          labels: null,
          tokenBudget: null,
          maxErrors: null,
          runTimeoutMs: null,
          concurrency: null,
        } as unknown as StudioRunOptions)
      : { concurrency: 2 },
});
