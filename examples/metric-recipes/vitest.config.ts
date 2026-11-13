import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Vitest's default pool, written down so that a change of the default cannot change how the
    // tests of this repository run.
    pool: 'forks',
    // Safety nets for a test that hangs, not bounds on speed. A test of the command starts a
    // process that checks all fixtures, and the default of 5 s is short for a busy machine.
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
