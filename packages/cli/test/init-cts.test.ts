import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

// `spawnSync` blocks the worker, so Vitest's test timer cannot fire while the runner runs. The
// `timeout` of the spawn is what stops a hung runner (it kills the process and the test fails with
// ETIMEDOUT); the test limit below is the outer net for everything else. Both are far above the
// 0.3-3 s that a runner takes on an idle machine and far below a hang: they are not bounds on speed.
const RUNNER_TIMEOUT_MS = 150_000;
it.each([
  ['jest', 'cts'],
  ['node-test', 'cts'],
  ['jest', 'ts'],
  ['node-test', 'ts'],
])(
  'runs a generated %s eval when existing tests use CommonJS %s',
  async (runner, extension) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'trialkit-init-cts-')));
    folders.push(root);
    const repo = fileURLToPath(new URL('../../../', import.meta.url));
    const modules = [
      ['@trialkit/core', 'packages/core'],
      [`@trialkit/${runner}`, `packages/${runner}`],
    ];
    if (runner === 'jest') {
      modules.push(
        ['@jest/globals', 'packages/jest/node_modules/@jest/globals'],
        ['jest', 'packages/jest/node_modules/jest'],
      );
    }
    for (const [name, source] of modules) {
      const destination = join(root, 'node_modules', name ?? '');
      mkdirSync(dirname(destination), { recursive: true });
      symlinkSync(join(repo, source ?? ''), destination, 'junction');
    }
    writeFileSync(join(root, 'package.json'), '{"private":true,"type":"commonjs"}\n');
    writeFileSync(join(root, `existing.test.${extension}`), '');
    let error = '';
    let output = '';
    const code = await main(['init', '--dir', root, '--runner', runner, '--ci', 'none', '--yes'], {
      stdout: (text) => {
        output += text;
      },
      stderr: (text) => {
        error += text;
      },
    });
    expect({ code, error }).toEqual({ code: 0, error: '' });
    if (runner === 'jest') expect(output).toContain('Jest needs a TypeScript transformer');
    const args =
      runner === 'jest'
        ? [join(repo, 'packages/jest/node_modules/jest/bin/jest.js'), '--runInBand', 'evals']
        : ['--test', `evals/example.eval.test.${extension}`];
    const result = spawnSync(process.execPath, args, {
      cwd: root,
      encoding: 'utf8',
      timeout: RUNNER_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    expect(result.status, `${result.error ?? ''}${result.stderr}${result.stdout}`).toBe(0);
  },
  180_000,
);
