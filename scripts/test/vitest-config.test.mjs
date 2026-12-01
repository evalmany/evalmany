import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..');
const { test: rootTest } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts;
const testCommands = rootTest.slice(rootTest.indexOf('"') + 1, -1).split(' && ');
const pytestCommands = testCommands.filter((command) => command.startsWith('uv run pytest '));

/** The pytest safety net, read only from its own TOML section. */
function pytestTimeout(text) {
  const section = text.split(/^\[tool\.pytest\.ini_options\][^\S\r\n]*$/m)[1]?.split(/^\[/m)[0];
  return Number(/^timeout\s*=\s*(\d+)\s*$/m.exec(section ?? '')?.[1]);
}

describe('the pytest safety net', () => {
  it.each([
    'pyproject.toml',
    'examples/metric-recipes/pyproject.toml',
    'examples/quickstart-pytest/pyproject.toml',
  ])('%s limits a hung test and detects a removed limit', (file) => {
    const text = readFileSync(join(root, file), 'utf8');
    expect(pytestTimeout(text)).toBe(300);
    expect(pytestTimeout(text.replace(/^timeout\s*=\s*300\s*$/m, ''))).toBeNaN();
  });
});

describe('the lint gate', () => {
  it('makes Biome warnings fail instead of passing the check', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const rejectsWarnings = /\bbiome check\b[^&]*--error-on-warnings\b/;
    expect(manifest.scripts.lint).toMatch(rejectsWarnings);
    expect(manifest.scripts.lint.replace('--error-on-warnings', '')).not.toMatch(rejectsWarnings);
  });
});

// With psutil, pytest-xdist `-n auto` uses physical cores; otherwise it uses logical CPUs.
// This repository has no psutil, so it started 32 workers on a 32-thread machine, the same load
// as the 31 Vitest workers that starved child processes. The cap matches the Vitest one.
describe('the pytest worker cap', () => {
  it('runs root pytest with at most 8 xdist workers', () => {
    const pytest = pytestCommands.join(' && ');
    expect(pytest).toMatch(/\s-n auto\b/);
    expect(pytest).toMatch(/\s--maxprocesses=8\b/);
  });

  it('runs metric-recipes pytest with at most 8 xdist workers', () => {
    const { test } = JSON.parse(
      readFileSync(join(root, 'examples/metric-recipes/package.json'), 'utf8'),
    ).scripts;
    const pytest = test.slice(test.indexOf('pytest'));
    expect(pytest).toMatch(/\s-n auto\b/);
    expect(pytest).toMatch(/\s--maxprocesses=8\b/);
  });

  it('runs nested pytest sessions in a serial lane without omitting their files', () => {
    expect(pytestCommands).toHaveLength(2);
    const [parallel, serial] = pytestCommands;
    for (const path of [
      'python/pytest/tests',
      'python/core/tests/test_boundary_regressions.py',
      'python/cli/tests/test_init_e2e.py',
    ]) {
      expect(parallel.split(' ')).toContain(`--ignore=${path}`);
      expect(serial.split(' ')).toContain(path);
    }
    expect(parallel).toMatch(/\s-n auto\b/);
    expect(parallel).toMatch(/\s--maxprocesses=8\b/);
    expect(serial).not.toMatch(/\s(?:-n|--numprocesses)(?:\s|=)/);
  });
});

describe('example runner limits', () => {
  it('runs examples serially so their worker caps do not multiply', () => {
    const args = testCommands.find((command) => command.startsWith('pnpm --filter=')).split(' ');
    expect(args).toContain('--filter=./examples/*');
    expect(args.filter((arg) => arg === '--workspace-concurrency=1')).toEqual([
      '--workspace-concurrency=1',
    ]);
  });

  it('caps every example Vitest test command', () => {
    const examples = readdirSync(join(root, 'examples'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, 'examples', entry.name, 'package.json'))
      .filter(existsSync);
    const commands = examples
      .map((file) => JSON.parse(readFileSync(file, 'utf8')).scripts?.test)
      .filter((command) => typeof command === 'string' && command.includes('vitest run'));
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(command).toMatch(/\bvitest run\s+--maxWorkers=8\b/);
      expect(command.replace('--maxWorkers=8', '')).not.toMatch(/\bvitest run\s+--maxWorkers=8\b/);
    }
  });

  it('runs the nested Studio Vitest fixture in one fork', async () => {
    const options = await testOptions('packages/studio/test/fixtures/test-form/vitest.config.mjs');
    expect(options.maxWorkers).toBe(1);
  });
});

/** The Vitest configs of the repository that Git tracks or would track, relative to the root. */
function configFiles() {
  const listed = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*vitest.config.*'],
    { cwd: root, encoding: 'utf8', timeout: 120_000 },
  );
  return listed
    .split('\n')
    .filter((file) => file && existsSync(join(root, file)))
    .sort();
}

/** The `test` options of a config file. A config can be a function of the mode (the minimal example). */
async function testOptions(file) {
  const { default: config } = await import(pathToFileURL(join(root, file)).href);
  const resolved =
    typeof config === 'function' ? await config({ mode: 'test', command: 'serve' }) : config;
  return resolved.test;
}

const files = configFiles();
if (files.length === 0) throw new Error('No Vitest configs found');

describe('the Vitest configs of the repository', () => {
  // `process.chdir` fails in a worker thread: with `--pool=threads`, 39 tests failed.
  it.each(files)('%s runs test files in forked processes', async (file) => {
    expect((await testOptions(file)).pool).toBe('forks');
  });

  // Each parent limit is its sequential child hang guards plus 60 s. Contract workspaces retain
  // their deliberately short limits to test that adapters turn those limits off.
  it.each([
    ['vitest.config.ts', 3 * 120_000 + 60_000, 120_000 + 60_000],
    ['examples/metric-recipes/vitest.config.ts', 3 * 120_000 + 60_000, 120_000],
    ['examples/history/vitest.config.ts', 120_000 + 60_000, 120_000],
    ['examples/config-from-db/vitest.config.ts', 120_000 + 60_000, 120_000],
  ])('%s leaves room for child deadlines', async (file, testLimit, hookLimit) => {
    const { testTimeout, hookTimeout } = await testOptions(file);
    expect(testTimeout).toBe(testLimit);
    expect(hookTimeout).toBe(hookLimit);
  });

  // A package that imported another one by name ran the build of that package (`dist`), so after an
  // edit in `packages/core/src` the tests of `packages/judge` ran the old code.
  it('the root config resolves a workspace package to its source, as tsc does', async () => {
    const byName = await import('@trialkit/core');
    const byFile = await import('../../packages/core/src/index.ts');

    expect(byName.runEval).toBe(byFile.runEval);
  });

  // Many files wait for a child process or the network. With one worker (the default on a runner
  // with 2 vCPUs), the wall time of the run was the sum of the times of the files. With 31 workers
  // on a 32-thread machine, module loading starved the tests that wait for a child process.
  it('the root config runs between 3 and 8 files at a time on any machine', async () => {
    const { workerCount } = await import(pathToFileURL(join(root, 'vitest.config.ts')).href);
    expect([2, 4, 5, 9, 32, 128].map(workerCount)).toEqual([3, 3, 4, 8, 8, 8]);
    expect((await testOptions('vitest.config.ts')).maxWorkers).toBe(
      workerCount(availableParallelism()),
    );
  });
});
