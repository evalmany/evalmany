// How scripts/contract.mjs runs the Jest workspaces (the format of a harness is described there).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// One process (--runInBand): Jest then gives the reporter the errors that the tests threw. From a
// worker it gets copies without the message.
const command = (dir, args) => [join(dir, 'node_modules/jest/bin/jest.js'), '--runInBand', ...args];
export default {
  name: 'jest',
  workspaces: ['jest-29.0.0', 'jest-29', 'jest-30.0.0', 'jest-30'],
  packages: ['core', 'jest'],
  version: (dir) =>
    JSON.parse(readFileSync(join(dir, 'node_modules/jest/package.json'), 'utf8')).version,
  command,
  nameFilter: (pattern) => ['-t', pattern],
  // Jest shards by test file.
  shard: (index, count) => [`--shard=${index}/${count}`],
  // Jest runs a failed test again, which the adapter cannot turn off: it reports the first result
  // again. No shuffled run: `--randomize` also shuffles the tests of a suite, and `set checks` must
  // run after the cases. A test file cannot run its tests at the same time: no `--concurrent`.
  // Without globals, the adapter must take `describe`, `test` and `afterAll` from @jest/globals.
  extraRuns: [
    {
      name: 'retries',
      args: ['--setupFilesAfterEnv', join(import.meta.dirname, 'retries.cjs')],
      detail: 'jest.retryTimes(2)',
    },
    { name: 'no globals', args: ['--injectGlobals=false'] },
  ],
  // The test file of the focused run is in a directory that the config does not match, so the other
  // runs do not run it: a focused test leaves out every other test of its file.
  only: { command: (dir) => command(dir, ['--testMatch', '<rootDir>/only/*.test.cjs']) },
};
