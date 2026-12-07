// How scripts/contract.mjs runs the Vitest workspaces (the format of a harness is described there).
import { join } from 'node:path';
import shared from '../shared.cjs';

const { version, shard } = shared;

const reporter = join(import.meta.dirname, 'reporter.mjs');
const seed = Math.floor(Math.random() * 1_000_000);
const shuffled = [
  '--sequence.shuffle',
  `--sequence.seed=${seed}`,
  '--sequence.concurrent',
  '--retry=2',
];

const command = (dir, args) => [
  join(dir, 'node_modules/vitest/vitest.mjs'),
  'run',
  `--reporter=${reporter}`,
  ...args,
];

export default {
  name: 'vitest',
  workspaces: ['vitest-4.1.12', 'vitest-5.0.3', 'vitest-5'],
  packages: ['core', 'vitest'],
  version: (dir) => version(dir, 'vitest'),
  command,
  nameFilter: (pattern) => ['-t', pattern],
  parallelFiles: {
    files: ['lifecycle.eval.ts', 'concurrency.eval.ts'],
    args: [
      '--fileParallelism',
      '--pool=forks',
      '--config',
      join(import.meta.dirname, 'parallel.config.mjs'),
      '--maxWorkers=2',
      join(import.meta.dirname, 'lifecycle.eval.ts'),
      join(import.meta.dirname, 'concurrency.eval.ts'),
    ],
  },
  // Vitest shards by test file, so each eval runs in one shard, and each test in exactly one.
  shard,
  // Shuffled, concurrent and with runner retries, which the adapter turns off for its tests. And in
  // a vm context (`vmThreads`): there, what `fetch().json()` returns is an object of another realm.
  extraRuns: [
    { name: 'shuffled', args: shuffled, detail: shuffled.join(' ') },
    { name: 'vmThreads', args: ['--pool=vmThreads'], detail: '--pool=vmThreads' },
  ],
  nativeConcurrency: {
    command: (dir, args) => command(dir, [...args, '--dir', join(import.meta.dirname, 'native')]),
    args: [...shuffled, '--maxConcurrency=2'],
  },
  // The abort run is the only test file in its directory, and the other runs do not scan it. The
  // reporter cancels the run (reporter.mjs), so no other test file may run with it.
  abort: { command: (dir) => command(dir, ['--dir', join(import.meta.dirname, 'abort')]) },
  // The run of the focused test has its test file alone in its directory, and the other runs do not
  // scan it: a focused test leaves out every other test of its file. `--allowOnly` lets it run in
  // CI, where Vitest refuses a focused test by default.
  only: {
    command: (dir) => command(dir, ['--allowOnly', '--dir', join(import.meta.dirname, 'only')]),
  },
  // The adapter sets these options on each test.
  testOptions: { concurrent: false, shuffle: false, retry: 0, repeats: 0 },
};
