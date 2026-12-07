// How scripts/contract.mjs runs the node:test workspace (the format of a harness is described
// there). node:test is part of Node.js, so the workspace runs on the Node.js that runs the script.
// The files must stay in the workspace for node:test to resolve its injected adapter. Their shared
// definitions resolve core from packages/core/dist, while the adapter resolves its injected copy.
// This deliberately exercises two copies; Vitest and Jest dedupe core through their configs.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// node:test imports a custom reporter, so on Windows the path must be a file: URL.
const reporter = pathToFileURL(join(import.meta.dirname, 'reporter.mjs')).href;

const [major, minor] = process.versions.node.split('.').map(Number);
/** Node.js 22.18 and 23.6 or later strip types by default; the flag turns it on in earlier ones. */
const stripsTypesByDefault =
  major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
/**
 * Before Node.js 24, `--test-timeout` also applies to the test file itself, so every file fails
 * after the timeout. There the suite does not check that the adapter turns off the timeout.
 */
const defaultTimeout = major >= 24 ? ['--test-timeout=100'] : [];

const testFiles = (dir) =>
  readdirSync(dir)
    .filter((file) => file.endsWith('.test.mjs'))
    .map((file) => join(dir, file));

const command = (dir, args, files = testFiles(dir)) => [
  ...(stripsTypesByDefault ? [] : ['--experimental-strip-types']),
  '--test',
  // Match the serial Jest/Vitest contracts. CPU-count file workers can consume the 50 ms run
  // deadline before the first case starts; adapter case concurrency is tested within its file.
  '--test-concurrency=1',
  `--test-reporter=${reporter}`,
  // The default test timeout: shorter than the `slow` case and the slow reporter's close (300 ms,
  // definitions.ts). The adapter turns it off for the eval's tests and for the closing hook.
  ...defaultTimeout,
  ...args,
  ...files,
];

export default {
  name: 'node-test',
  workspaces: ['node-test'],
  packages: ['core', 'node-test'],
  notice:
    major < 24
      ? 'Node before 24 cannot check that the adapter disables the per-test runner timeout'
      : undefined,
  version: () => process.versions.node,
  command,
  nameFilter: (pattern) => [`--test-name-pattern=${pattern}`],
  skipFilter: {
    args: ['--test-skip-pattern=overlap-second$'],
    command: (dir, args) => command(dir, args, [join(dir, 'concurrency.test.mjs')]),
  },
  // node:test shards by test file.
  shard: (index, count) => [`--test-shard=${index}/${count}`],
  // No shuffled run: `--test-randomize` (newer Node.js versions) also shuffles the tests of a suite,
  // and `set checks` must run after the cases. No retries: node:test has none.
  extraRuns: [],
  nativeConcurrency: {
    command: (dir, args) => command(dir, args, [join(dir, 'native-concurrency.mjs')]),
    args: [],
  },
  // The test file of the abort run is not one of the `.test.mjs` files that the other runs list.
  abort: { command: (dir) => command(dir, [], [join(dir, 'abort.mjs')]) },
  // The test file of the focused run is not one of the `.test.mjs` files either: `--test-only` runs
  // only the `only` tests of each file that it gets, so a file with none would run no test.
  only: { command: (dir) => command(dir, ['--test-only'], [join(dir, 'only.mjs')]) },
};
