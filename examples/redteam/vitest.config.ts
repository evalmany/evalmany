import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Vitest's default pool, written down so that a change of the default cannot change how the
    // tests of this repository run.
    pool: 'forks',
    // A compare test starts the built CLI, which has a 30 s hang guard; 60 s remain for the setup.
    // These are hang guards, not speed requirements.
    testTimeout: 120_000 + 60_000,
    hookTimeout: 120_000,
  },
});
