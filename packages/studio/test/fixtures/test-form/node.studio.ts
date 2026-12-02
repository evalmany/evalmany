import { studio } from '@trialkit/studio';

// The run limit that a mode asks for. Other modes use the default of 10 minutes.
const limits = new Map<unknown, number>([
  ['slow-hang', 300],
  ['block-runner', 300],
  ['linger', 3_000],
  ['bad-limit', 0],
]);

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
  runOptions: (config) =>
    Object.defineProperty(
      {
        labels: {
          model: 'fixture',
          ...('mode' in config &&
            (config.mode === 'labels-reordered' || config.mode === 'labels-mismatch') && {
              revision: '\ud800',
            }),
        },
        maxErrors: 'mode' in config && config.mode === 'max-errors-stop' ? 1 : 10,
        runTimeoutMs: limits.get('mode' in config ? config.mode : undefined) ?? 600_000,
      },
      'tokenBudget',
      { value: 500 },
    ),
});
