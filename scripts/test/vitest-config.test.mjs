import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..');

/** The Vitest configs of the repository that Git tracks or would track, relative to the root. */
function configFiles() {
  const listed = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '--', '*vitest.config.*'],
    { cwd: root, encoding: 'utf8' },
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
  // with 2 vCPUs), the wall time of the run was the sum of the times of the files.
  it('the root config runs at least 3 files at a time', async () => {
    expect((await testOptions('vitest.config.ts')).maxWorkers).toBeGreaterThanOrEqual(3);
  });
});
