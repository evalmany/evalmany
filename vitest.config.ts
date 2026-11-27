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
    // The default is one worker less than the CPUs, which is 1 on a runner with 2 vCPUs: the files
    // then ran one after another (334 s of wall time for files that take 280 s together). Many files
    // wait for a child process or an HTTP call and leave their CPU idle, so a few more workers than
    // CPUs finish sooner (123 s against 175 s with 3 workers on 2 CPUs). Many workers fail the other
    // way: with 31 forks on a 32-thread machine the forks spent 82% of the run loading modules, the
    // run took 519 s, and 16 tests that wait for a child process timed out; with 8 it took 52 s and
    // all passed. So the count stays between 3 and 8.
    maxWorkers: workerCount(availableParallelism()),
    // Safety nets for a test or a hook that hangs, not bounds on speed. The defaults (5 s and 10 s)
    // failed on a busy machine: a test that takes 55 ms was stopped at 5 s, and so was the hook that
    // writes the histories of the CLI tests. Do not rely on these numbers. A test about a limit
    // sets its own, in the option that the limit belongs to (`trialTimeoutMs`).
    testTimeout: 60_000,
    hookTimeout: 120_000,
    coverage: {
      provider: 'v8',
      reporter: ['text'],
    },
  },
});
