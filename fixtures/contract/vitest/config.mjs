import { fileURLToPath } from 'node:url';

/**
 * The Vitest config of a fixture workspace: it runs the contract suite in this directory with the
 * Vitest version of the workspace. `configUrl` is the `import.meta.url` of the workspace's config.
 */
export function contractConfig(configUrl) {
  return {
    root: fileURLToPath(new URL('.', configUrl)),
    resolve: {
      // The test files are outside the workspace. Resolve these packages from the workspace root,
      // so that the suite loads the workspace's copies, which load the workspace's Vitest.
      dedupe: ['@evalmany/core', '@evalmany/vitest'],
    },
    test: {
      dir: fileURLToPath(new URL('.', import.meta.url)),
      include: ['*.eval.ts'],
      // Vitest timeouts shorter than the `slow` case and the slow reporter's close (300 ms,
      // definitions.ts). The adapter turns off the timeouts of its tests and of the hook that
      // closes the reporters, so both pass (`suites.timeouts`). The timers run in real time.
      testTimeout: 100,
      hookTimeout: 100,
      // One test file at a time avoids concurrent rewrites of shared module temp files on Windows.
      // The adapter does not depend on file parallelism.
      fileParallelism: false,
      // The default pool of Vitest, set here so that a new default does not change how the
      // suite runs.
      pool: 'forks',
    },
  };
}
