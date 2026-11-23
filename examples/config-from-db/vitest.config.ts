import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Vitest's default pool, written down so that a change of the default cannot change how the
    // tests of this repository run.
    pool: 'forks',
    // The verbose reporter prints the trial counts under each test.
    reporters: ['verbose'],
    // Safety nets for a test or a hook that hangs, not bounds on speed. The same as the root config:
    // a busy machine stopped a fast test on the default 5 s. The call of `trialkit compare` in
    // promote.ts has a shorter limit, so a CLI that hangs fails with a reason before these nets.
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
