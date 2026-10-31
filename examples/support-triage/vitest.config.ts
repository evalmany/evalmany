import { defineConfig } from 'vitest/config';

// Two projects: unit tests run on every change; evals call real models and run on demand
// (`pnpm eval`), on a schedule, or with `vitest run --project evals --changed main`.
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/**/*.test.ts'] } },
      { test: { name: 'evals', include: ['evals/**/*.eval.test.ts'] } },
    ],
  },
});
