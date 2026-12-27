import { fileURLToPath } from 'node:url';
import { studio } from '@evalmany/studio';

export default studio({
  test: {
    runner: 'vitest',
    file: './vitest.test.mjs',
    args: ['--config', fileURLToPath(new URL('./vitest.config.mjs', import.meta.url))],
  },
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
