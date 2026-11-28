import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Vitest's default pool, written down so that a change of the default cannot change how the
    // tests of this repository run.
    pool: 'forks',
    // The verbose reporter prints the trial counts under each test.
    reporters: ['verbose'],
    // One test child has a 120 s hang guard; 60 s remains for setup and cleanup.
    // No hook starts a child. These are hang guards, not speed requirements.
    testTimeout: 120_000 + 60_000,
    hookTimeout: 120_000,
  },
});
