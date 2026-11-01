// How scripts/contract.mjs runs the Jest workspaces (the format of a harness is described there).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export default {
  name: 'jest',
  workspaces: ['jest-29', 'jest-30'],
  packages: ['core', 'jest'],
  version: (dir) =>
    JSON.parse(readFileSync(join(dir, 'node_modules/jest/package.json'), 'utf8')).version,
  // One process (--runInBand): Jest then gives the reporter the errors that the tests threw. From a
  // worker it gets copies without the message.
  command: (dir, args) => [join(dir, 'node_modules/jest/bin/jest.js'), '--runInBand', ...args],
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
};
