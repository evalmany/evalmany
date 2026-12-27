const { join } = require('node:path');

/**
 * The Jest config of a fixture workspace: it runs the contract suite in this directory with the
 * Jest version of the workspace. `workspace` is the directory of the workspace's config.
 */
function contractConfig(workspace) {
  const fromWorkspace = (name) => require.resolve(name, { paths: [workspace] });
  return {
    rootDir: __dirname,
    testMatch: ['<rootDir>/*.test.cjs'],
    // The test files are outside the workspace. Map these packages to the workspace's copies, so
    // that the suite loads them, and they load the workspace's Jest. (The Vitest config does the
    // same with resolve.dedupe.)
    moduleNameMapper: Object.fromEntries(
      [
        '@evalmany/core',
        '@evalmany/core/adapter',
        '@evalmany/core/node',
        '@evalmany/core/util',
        '@evalmany/jest',
      ].map((name) => [`^${name}$`, fromWorkspace(name)]),
    ),
    // definitions.ts is TypeScript.
    transform: { '\\.ts$': [join(__dirname, 'transform.cjs'), { workspace }] },
    // Jest timeouts shorter than the `slow` case and the slow reporter's close (300 ms,
    // definitions.ts). The adapter turns off the timeouts of its tests and of the hook that closes
    // the reporters, so both pass (`suites.timeouts`). The timers run in real time.
    testTimeout: 100,
    // The reporter reads the console output (the adapter's notes) from the test results. Jest
    // prints it live instead when it runs verbose, which is its default for a single test file.
    verbose: false,
    watchman: false,
    reporters: [join(__dirname, 'reporter.cjs')],
  };
}

module.exports = { contractConfig };
