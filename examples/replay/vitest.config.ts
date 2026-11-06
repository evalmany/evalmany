import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Vitest's default pool, written down so that a change of the default cannot change how the
    // tests of this repository run.
    pool: 'forks',
    // The verbose reporter prints the trial counts under each test.
    reporters: ['verbose'],
  },
});
