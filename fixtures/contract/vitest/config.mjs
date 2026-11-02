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
      dedupe: ['@trialkit/core', '@trialkit/vitest'],
    },
    test: {
      dir: fileURLToPath(new URL('.', import.meta.url)),
      include: ['*.eval.ts'],
      // Vitest timeouts shorter than the `slow` case and the slow reporter's close (300 ms,
      // definitions.ts). The adapter turns off the timeouts of its tests and of the hook that
      // closes the reporters, so both pass (`suites.timeouts`). The timers run in real time.
      testTimeout: 100,
      hookTimeout: 100,
      // One test file at a time. Vitest 4.0.0 (forks pool) rewrites the temp file of a shared
      // module (definitions.ts) for each worker that imports it. On Windows the atomic rename fails
      // while another worker reads the file, and the fallback write can give that worker an empty
      // module. The adapter does not depend on file parallelism.
      fileParallelism: false,
      // The default pool of Vitest, set here so that a new default does not change how the
      // suite runs.
      pool: 'forks',
    },
  };
}
