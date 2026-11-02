import { execFileSync } from 'node:child_process';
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
  return listed.split('\n').filter(Boolean).sort();
}

/** The `test` options of a config file. A config can be a function of the mode (the minimal example). */
async function testOptions(file) {
  const { default: config } = await import(pathToFileURL(join(root, file)).href);
  const resolved =
    typeof config === 'function' ? await config({ mode: 'test', command: 'serve' }) : config;
  return resolved.test;
}

const files = configFiles();

describe('the Vitest configs of the repository', () => {
  it('are the root config, the examples and the contract workspaces', () => {
    // A new config gets its pin through the test below. This list makes a person read it.
    expect(files).toEqual([
      'examples/config-from-db/vitest.config.ts',
      'examples/minimal/vitest.config.ts',
      'examples/support-triage/vitest.config.ts',
      'fixtures/vitest-4.0/vitest.config.mjs',
      'fixtures/vitest-5.0/vitest.config.mjs',
      'fixtures/vitest-5/vitest.config.mjs',
      'vitest.config.ts',
    ]);
  });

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
});
