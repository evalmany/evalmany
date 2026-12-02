import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import { workspaceAliases } from './scripts/typecheck-paths.mjs';

/** Root Vitest workers for a machine with `cpus` logical CPUs; see `maxWorkers` below. */
export function workerCount(cpus: number): number {
  return Math.min(8, Math.max(3, cpus - 1));
}

export default defineConfig({
  // A test imports `@trialkit/*` from the source, as `tsc` does: the aliases are the `paths` of the
  // tsconfig.json of each package. Without them, a package imported another one by name from its
  // `dist`, and after an edit in `packages/core/src` the tests of `packages/judge` ran the old build.
  // The tests of a built bin (`built-cli.test.ts`) and of the child processes of Studio run `dist` on
  // purpose: each starts a process of its own, which no alias reaches.
  resolve: { alias: workspaceAliases(fileURLToPath(new URL('.', import.meta.url))) },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'scripts/test/**/*.test.mjs'],
    // The goldens of `trialkit init` are sample projects, with test files of their own: data, not
    // tests of this repository (`scripts/generate-init.mjs` writes them).
    exclude: [...configDefaults.exclude, 'packages/cli/test/init/**'],
    // Forked processes, which is Vitest's default. Tests call `process.chdir`, and a worker thread
    // cannot: `--pool=threads` fails 39 tests. A flag on the command line still wins over this.
    pool: 'forks',
    // Many tests wait for children. Use at least three forks to overlap those waits
    // and at most eight to avoid starving them.
    maxWorkers: workerCount(availableParallelism()),
    // A test may run three sequential 120 s children; leave 60 s for setup and cleanup. Hooks
    // get 120 s for their child plus 60 s. These are hang guards, not speed requirements.
    testTimeout: 3 * 120_000 + 60_000,
    hookTimeout: 120_000 + 60_000,
    coverage: {
      provider: 'v8',
      reporter: ['text'],
    },
  },
});
