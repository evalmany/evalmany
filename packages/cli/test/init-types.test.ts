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

async function writeTypeProject(root: string, runner: string, model: string, syntax: string) {
  const dir = join(root, 'projects', `${runner}-${model}-${syntax}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ private: true, type: syntax === 'module' ? 'module' : 'commonjs' }),
  );
  writeFileSync(join(dir, 'tsconfig.json'), '{}\n');
  if (runner === 'jest') writeFileSync(join(dir, 'jest.config.cjs'), '// Project transformer.\n');
  if (syntax !== 'module')
    writeFileSync(join(dir, `existing.test.${syntax === 'commonjs' ? 'cts' : 'ts'}`), '');
  let error = '';
  const code = await main(
    ['init', '--dir', dir, '--runner', runner, '--model', model, '--ci', 'none', '--yes'],
    {
      stdout: () => undefined,
      stderr: (text) => {
        error += text;
      },
    },
  );
  expect({ code, error }).toEqual({ code: 0, error: '' });
}

// The compiler has 120 s; another 120 s covers all project setup and cleanup.
it('typechecks every generated TypeScript runner and model without paid calls', {
  timeout: 120_000 + 120_000,
}, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-init-types-')));
  folders.push(root);
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const link = (name: string, target: string) => {
    const destination = join(root, 'node_modules', name);
    mkdirSync(dirname(destination), { recursive: true });
    symlinkSync(join(repo, target), destination, 'junction');
  };
  for (const name of ['core', 'vitest', 'jest', 'node-test', 'replay', 'judge'])
    link(`@evalmany/${name}`, `packages/${name}`);
  link('vitest', 'node_modules/vitest');
  link('@jest/globals', 'packages/jest/node_modules/@jest/globals');
  link('@types/node', 'node_modules/@types/node');
  link('openai', 'packages/judge/node_modules/openai');
  link('ai', 'packages/judge/node_modules/ai');
  writeFileSync(
    join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2024',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        skipLibCheck: true,
        noEmit: true,
        types: ['node'],
      },
      include: ['projects/**/*.ts', 'projects/**/*.cts'],
    }),
  );
  for (const runner of ['vitest', 'jest', 'node-test']) {
    for (const model of ['fake', 'openai', 'ai-sdk']) {
      for (const syntax of ['module', 'commonjs', 'commonjs-ts']) {
        await writeTypeProject(root, runner, model, syntax);
      }
    }
  }
  const tsc = join(repo, 'node_modules/typescript/bin/tsc');
  const result = spawnSync(
    process.execPath,
    [tsc, '-p', join(root, 'tsconfig.json'), '--pretty', 'false'],
    { cwd: root, encoding: 'utf8', timeout: 120_000 },
  );
  expect(result.stdout + result.stderr).toBe('');
  expect(result.status).toBe(0);
});
