import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The verbose reporter prints the trial counts under each test.
  test: { reporters: ['verbose'] },
});
