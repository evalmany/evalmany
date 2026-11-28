import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..');

/** The pytest safety net, read only from its own TOML section. */
function pytestTimeout(text) {
  const section = text.split(/^\[tool\.pytest\.ini_options\][^\S\r\n]*$/m)[1]?.split(/^\[/m)[0];
  return Number(/^timeout\s*=\s*(\d+)\s*$/m.exec(section ?? '')?.[1]);
}

describe('the pytest safety net', () => {
  it('limits a hung test and detects a removed limit', () => {
    const text = readFileSync(join(root, 'pyproject.toml'), 'utf8');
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
  it.each(['package.json', 'examples/metric-recipes/package.json'])(
    '%s runs pytest with at most 8 xdist workers',
    (file) => {
      const { test } = JSON.parse(readFileSync(join(root, file), 'utf8')).scripts;
      const pytest = test.slice(test.indexOf('pytest'));
      expect(pytest).toMatch(/\s-n auto\b/);
      expect(pytest).toMatch(/\s--maxprocesses=8\b/);
    },
  );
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

  // The default limits (5 s for a test, 10 s for a hook) failed tests that take 55 ms when the
  // machine was busy. The contract workspaces keep their short limits on purpose: they test that
  // the adapters turn the limits of the runner off.
  it('the root config has limits that only a hung test or hook reaches', async () => {
    const { testTimeout, hookTimeout } = await testOptions('vitest.config.ts');

    expect(testTimeout).toBeGreaterThanOrEqual(30_000);
    expect(hookTimeout).toBeGreaterThanOrEqual(60_000);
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
