import { spawnSync } from 'node:child_process';
import {
  cpSync,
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
import { delimiter, dirname, join } from 'node:path';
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

function link(root: string, name: string, source: string): void {
  const destination = join(root, 'node_modules', name);
  mkdirSync(dirname(destination), { recursive: true });
  symlinkSync(source, destination, 'junction');
}

async function jestProject(type: string, test: (root: string) => Promise<void>): Promise<void> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-init-jest-')));
  try {
    for (const [name, source] of jestModules()) link(root, name, source);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ private: true, type, devDependencies: { jest: '^29.7.0' } }),
    );
    await test(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runJest(root: string, extra: NodeJS.ProcessEnv = {}): void {
  // Run the generated script as npm does, with the fixture Jest binary on PATH.
  const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const bin = join(repo, 'fixtures/jest-29/node_modules/.bin');
  const result = spawnSync(`${scripts.eval} --runInBand`, {
    shell: true,
    cwd: root,
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}`, ...extra },
    encoding: 'utf8',
    timeout: 120_000,
  });
  expect(result.status, `${result.error ?? ''}${result.stderr}${result.stdout}`).toBe(0);
  expect(result.stderr).toMatch(/Tests:\s+1 passed/);
}

it('runs a Jest example after switching from Vitest without removing the Vitest file', async () => {
  await jestProject('commonjs', async (root) => {
    const args = ['init', '--dir', root, '--ci', 'none', '--yes'];
    const io = {
      stdout: () => {},
      stderr: (text: string) => {
        throw new Error(text);
      },
    };
    expect(await main([...args, '--runner', 'vitest'], io)).toBe(0);
    const original = join(root, 'evals/example.eval.test.mjs');
    const vitest = readFileSync(original, 'utf8');
    expect(await main([...args, '--runner', 'jest', '--force'], io)).toBe(0);
    expect(readFileSync(original, 'utf8')).toBe(vitest);
    runJest(root);
  });
}, 150_000);

it.each(['commonjs', 'module'])(
  'runs the generated Eval script on Jest 29 (%s)',
  async (type) => {
    await jestProject(type, async (root) => {
      let error = '';
      const code = await main(['init', '--dir', root, '--ci', 'none', '--yes'], {
        stdout: () => {},
        stderr: (text) => {
          error += text;
        },
      });
      expect(code, error).toBe(0);
      runJest(root);
    });
  },
  150_000,
);

it('loads the chosen AI SDK on default CommonJS Jest and replays offline', async () => {
  await jestProject('commonjs', async (root) => {
    let error = '';
    let sdk: string | undefined;
    const code = await main(
      ['init', '--dir', root, '--ci', 'none', '--yes', '--model', 'ai-sdk', '--install'],
      {
        stdout: () => {},
        stderr: (text) => {
          error += text;
        },
        install: async (_pm, args) => {
          sdk = args.find((arg) => arg.startsWith('ai@'));
          const judge = join(repo, 'packages/judge');
          const dependency = sdk === 'ai@^6.0.214' ? 'ai6-min' : 'ai';
          link(root, 'ai', join(judge, 'node_modules', dependency));
          link(root, '@evalmany/replay', join(repo, 'packages/replay'));
          // Resolve the judge's ai peer from this consumer, not from the workspace.
          const destination = join(root, 'node_modules/@evalmany/judge');
          mkdirSync(destination);
          cpSync(join(judge, 'package.json'), join(destination, 'package.json'));
          cpSync(join(judge, 'dist'), join(destination, 'dist'), { recursive: true });
        },
      },
    );
    expect(code, error).toBe(0);
    const file = join(root, 'evals/example.eval.test.js');
    const sample = readFileSync(file, 'utf8');
    const reply = {
      content: [{ type: 'text', text: 'billing' }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: { inputTokens: { total: 1, noCache: 1 }, outputTokens: { total: 1, text: 1 } },
      warnings: [],
    };
    writeFileSync(
      file,
      `globalThis.fetch = async () => Response.json(${JSON.stringify(reply)});\n${sample}`,
    );
    runJest(root, { EVALMANY_RECORD: '1', AI_GATEWAY_API_KEY: 'fake-key' });
    writeFileSync(file, sample);
    runJest(root, { EVALMANY_RECORD: '', AI_GATEWAY_API_KEY: '' });
    expect(sdk).toBe('ai@^6.0.214');
  });
}, 270_000);
