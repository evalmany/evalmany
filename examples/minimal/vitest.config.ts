import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => ({
  test: {
    // The verbose reporter prints the trial counts under each test.
    reporters: ['verbose'],
    // `pnpm record` is `vitest run --mode record`. It sets TRIALKIT_RECORD in every shell, which a
    // `VAR=1 command` prefix does not: that works in a POSIX shell only.
    env: mode === 'record' ? { TRIALKIT_RECORD: '1' } : {},
  },
}));
