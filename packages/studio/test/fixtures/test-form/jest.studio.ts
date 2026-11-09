import { fileURLToPath } from 'node:url';
import { studio } from '@trialkit/studio';

export default studio({
  test: {
    runner: 'jest',
    file: './jest.test.cjs',
    args: ['--config', fileURLToPath(new URL('./jest.config.cjs', import.meta.url)), '--runInBand'],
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
