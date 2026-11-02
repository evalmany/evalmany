import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => ({
  test: {
    // Vitest's default pool, written down so that a change of the default cannot change how the
    // tests of this repository run.
    pool: 'forks',
    // The verbose reporter prints the trial counts under each test.
    reporters: ['verbose'],
    // `pnpm record` is `vitest run --mode record`. It sets TRIALKIT_RECORD in every shell, which a
    // `VAR=1 command` prefix does not: that works in a POSIX shell only.
    env: mode === 'record' ? { TRIALKIT_RECORD: '1' } : {},
  },
}));
