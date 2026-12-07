// How scripts/contract.mjs runs the Jest workspaces (the format of a harness is described there).
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import shared from '../shared.cjs';

const { version, shard } = shared;

function jestVersion(dir) {
  const installed = version(dir, 'jest');
  const workspaceRequire = createRequire(join(dir, 'package.json'));
  const requireJest = createRequire(workspaceRequire.resolve('jest/package.json'));
  const core = requireJest.resolve('@jest/core/package.json');
  const config = createRequire(core).resolve('jest-config/package.json');
  const circus = createRequire(config).resolve('jest-circus/package.json');
  const requireCircus = createRequire(circus);
  const runtime = requireCircus.resolve('jest-runtime/package.json');
  const snapshot = requireCircus.resolve('jest-snapshot/package.json');
  const globals = createRequire(runtime).resolve('@jest/globals/package.json');
  for (const file of [core, config, circus, runtime, snapshot, globals]) {
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    if (manifest.version !== installed) {
      throw new Error(`${manifest.name} is ${manifest.version}, but jest is ${installed}`);
    }
  }
  return installed;
}

// One process (--runInBand): Jest then gives the reporter the errors that the tests threw. From a
// worker it gets copies without the message.
const command = (dir, args) => [join(dir, 'node_modules/jest/bin/jest.js'), '--runInBand', ...args];
export default {
  name: 'jest',
  workspaces: ['jest-29.0.0', 'jest-29', 'jest-30.0.0', 'jest-30'],
  packages: ['core', 'jest'],
  version: jestVersion,
  command,
  nameFilter: (pattern) => ['-t', pattern],
  // Unlike the main contract, this run must use a child worker and exercise -t there.
  workerFilter: {
    command: (dir, args) => [
      join(dir, 'node_modules/jest/bin/jest.js'),
      '--maxWorkers=2',
      '--setupFilesAfterEnv',
      join(import.meta.dirname, 'worker-guard.cjs'),
      ...args,
    ],
  },
  parallelFiles: {
    files: ['lifecycle.test.cjs', 'concurrency.test.cjs'],
    args: [
      '--runTestsByPath',
      join(import.meta.dirname, 'lifecycle.test.cjs'),
      join(import.meta.dirname, 'concurrency.test.cjs'),
    ],
    command: (dir, args) => [
      join(dir, 'node_modules/jest/bin/jest.js'),
      '--maxWorkers=2',
      // Cached fast timings make Jest 29 and 30 run two files in band despite --maxWorkers.
      '--no-cache',
      '--setupFilesAfterEnv',
      join(import.meta.dirname, 'worker-guard.cjs'),
      join(import.meta.dirname, 'parallel-workers.cjs'),
      ...args,
    ],
    statesOnly: true,
  },
  // Jest shards by test file.
  shard,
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
  nativeConcurrency: {
    command: (dir, args) => command(dir, [...args, '--testMatch', '<rootDir>/native/*.test.cjs']),
    args: ['--injectGlobals=false'],
  },
  // The test file of the focused run is in a directory that the config does not match, so the other
  // runs do not run it: a focused test leaves out every other test of its file.
  only: { command: (dir) => command(dir, ['--testMatch', '<rootDir>/only/*.test.cjs']) },
};
