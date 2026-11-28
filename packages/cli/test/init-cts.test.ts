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

// The runner has its own hang guard. The enclosing test also needs time for project setup and
// cleanup; neither limit is a speed requirement.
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
  // 150 s for the runner plus 120 s for setup and cleanup.
  RUNNER_TIMEOUT_MS + 120_000,
);
