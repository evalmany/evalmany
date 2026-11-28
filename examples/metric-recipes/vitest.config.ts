import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Vitest's default pool, written down so that a change of the default cannot change how the
    // tests of this repository run.
    pool: 'forks',
    // One test starts three commands that each have a 120 s hang guard; 60 s remains after them.
    // No hook starts a command. These are hang guards, not speed requirements.
    testTimeout: 3 * 120_000 + 60_000,
    hookTimeout: 120_000,
  },
});
