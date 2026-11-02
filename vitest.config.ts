import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'scripts/test/**/*.test.mjs'],
    // Forked processes, which is Vitest's default. Tests call `process.chdir`, and a worker thread
    // cannot: `--pool=threads` fails 39 tests. A flag on the command line still wins over this.
    pool: 'forks',
    // Safety nets for a test or a hook that hangs, not bounds on speed. The defaults (5 s and 10 s)
    // failed on a busy machine: a test that takes 55 ms was stopped at 5 s, and so was the hook that
    // writes the histories of the CLI tests. Do not rely on these numbers. A test about a limit
    // sets its own, in the option that the limit belongs to (`trialTimeoutMs`).
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});
