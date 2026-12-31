import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { main } from '../src/cli.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const fixtureRequire = createRequire(join(repo, 'fixtures/jest-29/package.json'));

function jestModules(): [string, string][] {
  const jest = fixtureRequire.resolve('jest/package.json');
  const core = createRequire(jest).resolve('@jest/core/package.json');
  const runtime = createRequire(core).resolve('jest-runtime/package.json');
  const globals = createRequire(runtime).resolve('@jest/globals/package.json');
  return [
    ['jest', dirname(jest)],
    ['@jest/globals', dirname(globals)],
    ['@evalmany/core', join(repo, 'packages/core')],
    ['@evalmany/jest', join(repo, 'packages/jest')],
  ];
}

it.each(['commonjs', 'module'])(
  'runs the generated Eval script on Jest 29 (%s)',
  async (type) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-init-jest-')));
    try {
      for (const [name, source] of jestModules()) {
        const destination = join(root, 'node_modules', name);
        mkdirSync(dirname(destination), { recursive: true });
        symlinkSync(source, destination, 'junction');
      }
      const manifest = join(root, 'package.json');
      writeFileSync(
        manifest,
        JSON.stringify({ private: true, type, devDependencies: { jest: '^29.7.0' } }),
      );
      let error = '';
      const code = await main(['init', '--dir', root, '--ci', 'none', '--yes'], {
        stdout: () => {},
        stderr: (text) => {
          error += text;
        },
      });
      expect(code, error).toBe(0);
      // Run the generated script as npm does, with the fixture Jest binary on PATH.
      const { scripts } = JSON.parse(readFileSync(manifest, 'utf8'));
      const bin = join(repo, 'fixtures/jest-29/node_modules/.bin');
      const delimiter = process.platform === 'win32' ? ';' : ':';
      const result = spawnSync(`${scripts.eval} --runInBand`, {
        shell: true,
        cwd: root,
        env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` },
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(result.status, `${result.error ?? ''}${result.stderr}${result.stdout}`).toBe(0);
      expect(result.stderr).toMatch(/Tests:\s+1 passed/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  150_000,
);
