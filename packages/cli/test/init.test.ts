import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type * as Fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { main } from '../src/cli.js';
import { ACTION_REPOSITORY, BRAND } from '../src/commands/init/branding.js';
import { FLOORS } from '../src/commands/init/detect.js';
import { ignoresResults, updateGitignore } from '../src/commands/init/gitignore.js';
import { packageScripts } from '../src/commands/init/package-json.js';
import { type FilePlan, writePlan } from '../src/commands/init/plan.js';
import type { Io } from '../src/commands/output.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const APP_WORKFLOW = `.github/workflows/evalmany-demo-${createHash('sha256').update('apps/demo').digest('hex')}.yml`;
const PACKAGE_WORKFLOW = `.github/workflows/evalmany-demo-${createHash('sha256').update('packages/demo').digest('hex')}.yml`;
const folders: string[] = [];
const writeSeam = vi.hoisted(() => ({
  before: {} as {
    lstat?: (path: string) => void;
    open?: (path: string) => void;
    link?: (path: string) => void;
    rename?: (path: string) => void;
    unlink?: (path: string) => void;
  },
}));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    lstat: (...args: Parameters<typeof fs.lstat>) => {
      writeSeam.before.lstat?.(String(args[0]));
      return fs.lstat(...args);
    },
    open: (...args: Parameters<typeof fs.open>) => {
      if (args[1] === 'wx') writeSeam.before.open?.(String(args[0]));
      return fs.open(...args);
    },
    link: (...args: Parameters<typeof fs.link>) => {
      writeSeam.before.link?.(String(args[1]));
      return fs.link(...args);
    },
    rename: (...args: Parameters<typeof fs.rename>) => {
      writeSeam.before.rename?.(String(args[1]));
      return fs.rename(...args);
    },
    unlink: (...args: Parameters<typeof fs.unlink>) => {
      writeSeam.before.unlink?.(String(args[0]));
      return fs.unlink(...args);
    },
  };
});
afterEach(() => {
  writeSeam.before = {};
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
function scratch(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-init-')));
  folders.push(folder);
  return folder;
}
function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
function files(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    result[relative(root, path).replaceAll('\\', '/')] = readFileSync(path, 'utf8');
  }
  return result;
}
async function run(root: string, args: string[] = [], extra: Partial<Io> = {}) {
  let stdout = '';
  let stderr = '';
  const io: Io = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    actionCommit: SHA,
    ...extra,
  };
  const code = await main(['init', '--dir', root, ...args], io);
  return { code, stdout, stderr };
}

const rangeCases: { vitest: string; jest: string; accepted: boolean }[] = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/init/runner-ranges.json', import.meta.url), 'utf8'),
);

for (const runner of ['vitest', 'jest'] as const) {
  it.each(rangeCases)(`checks the manifest range before writing ($${runner})`, async (row) => {
    const root = scratch();
    const manifest = JSON.stringify({ devDependencies: { [runner]: row[runner] } });
    put(root, 'package.json', manifest);
    const result = await run(root, ['--yes', '--ci', 'none']);
    expect(result.code, result.stderr).toBe(row.accepted ? 0 : 1);
    if (!row.accepted) {
      expect(files(root)).toEqual({ 'package.json': manifest });
      expect(result.stderr).toContain(`${runner} ${row[runner]}`);
      expect(result.stderr).toContain(runner === 'vitest' ? '4.1.12' : '29.0.0');
    }
  });
}

describe('evalmany init', () => {
  it('plans without writing, then creates files and is unchanged on a second run', async () => {
    const root = scratch();
    const dry = await run(root, ['--yes', '--dry-run', '--install'], {
      install: async () => {
        throw new Error('dry run must not install');
      },
    });
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain('--- /dev/null');
    expect(files(root)).toEqual({});
    const first = await run(root, ['--yes']);
    expect(first.code).toBe(0);
    const before = files(root);
    expect(Object.keys(before)).toEqual(
      expect.arrayContaining([
        'package.json',
        '.gitignore',
        'evals/example.eval.test.mjs',
        '.github/workflows/evalmany.yml',
      ]),
    );
    const again = await run(root, ['--yes']);
    expect(again.code).toBe(0);
    expect(again.stdout.match(/^unchanged/gm)).toHaveLength(4);
    expect(files(root)).toEqual(before);
  });

  it('refuses all writes on a file or script conflict, and force replaces only those values', async () => {
    const root = scratch();
    put(root, 'evals/example.eval.test.mjs', 'mine\n');
    put(root, 'package.json', '{\n  "scripts": { "eval": "my command", "test": "existing" }\n}\n');
    const before = files(root);
    const conflict = await run(root, ['--yes']);
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toContain('nothing written');
    expect(files(root)).toEqual(before);
    const dryConflict = await run(root, ['--yes', '--dry-run']);
    expect(dryConflict.code).toBe(1);
    expect(dryConflict.stdout).not.toContain('--- a/evals/');
    expect(dryConflict.stdout).toContain('Dry run: nothing written.');
    expect(files(root)).toEqual(before);
    const forced = await run(root, ['--yes', '--force']);
    expect(forced.code).toBe(0);
    expect(JSON.parse(files(root)['package.json'] ?? '{}').scripts.test).toBe('existing');
    expect(files(root)['evals/example.eval.test.mjs']).toBe('mine\n');
  });

  it('never replaces a workflow that it does not own', async () => {
    const root = scratch();
    put(root, '.github/workflows/evalmany.yml', 'user content\n');
    const before = files(root);
    const conflict = await run(root, ['--yes']);
    expect(conflict.code).toBe(1);
    expect(conflict.stdout).toContain('conflict  .github/workflows/evalmany.yml');
    expect((await run(root, ['--yes', '--force'])).code).toBe(1);
    expect(files(root)).toEqual(before);
  });

  it('refuses an isolated script conflict and replaces it only with --force', async () => {
    const root = scratch();
    put(root, 'package.json', '{"scripts":{"eval":"my command","test":"keep"}}\n');
    const before = files(root);
    const conflict = await run(root, ['--yes']);
    expect(conflict.code).toBe(1);
    expect(conflict.stdout).toContain('scripts.eval is "my command"');
    expect(files(root)).toEqual(before);
    expect((await run(root, ['--yes', '--force'])).code).toBe(0);
    const pkg = JSON.parse(files(root)['package.json'] ?? '{}');
    expect(pkg.scripts).toEqual({
      eval: 'vitest run evals',
      'eval:report': 'evalmany report eval-results --out eval-results/report.html',
      test: 'keep',
    });
  });

  it.each([
    [['--runner', 'pytest'], 'uvx evalmany init'],
    [['--runner', 'unknown'], '--runner'],
    [['--model', 'unknown'], '--model'],
    [['--ci', 'unknown'], '--ci'],
    [['--pm', 'unknown'], '--pm'],
    [['--replay', '--no-replay'], '--replay'],
    [['unexpected'], 'positional'],
    [['--wat'], '--wat'],
  ])('rejects invalid arguments %s', async (args, message) => {
    const root = scratch();
    const result = await run(root, args);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(files(root)).toEqual({});
  });

  it('uses explicit answers without prompting and runs the requested install', async () => {
    const root = scratch();
    const calls: unknown[] = [];
    const result = await run(
      root,
      ['--runner', 'node-test', '--model', 'fake', '--pm', 'yarn', '--ci', 'none', '--install'],
      {
        prompt: async () => {
          throw new Error('must not prompt');
        },
        install: async (...args) => {
          calls.push(args);
        },
      },
    );
    expect(result.code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      'yarn',
      expect.arrayContaining(['add', '--dev', '@evalmany/node-test@^0.1.0']),
      root,
    ]);
    expect(existsSync(join(root, '.github'))).toBe(false);
  });

  it.skipIf(process.platform !== 'win32')(
    'passes version ranges to a real Windows npm shim',
    async () => {
      const root = scratch();
      const bin = join(root, 'bin');
      const capture = join(root, 'received.json');
      put(
        root,
        'bin/record.cjs',
        "require('node:fs').writeFileSync(process.env.EVALMANY_CAPTURE, JSON.stringify(process.argv.slice(2)))",
      );
      put(
        root,
        'bin/npm.cmd',
        `@echo off\r\n"${process.execPath}" "${join(bin, 'record.cjs')}" %*\r\n`,
      );
      vi.stubEnv('PATH', `${bin};${process.env['PATH'] ?? ''}`);
      vi.stubEnv('EVALMANY_CAPTURE', capture);
      try {
        const result = await run(root, ['--yes', '--install', '--pm', 'npm', '--ci', 'none']);
        expect(result.code).toBe(0);
        expect(JSON.parse(readFileSync(capture, 'utf8'))).toEqual([
          'install',
          '--save-dev',
          '@evalmany/core@^0.1.0',
          '@evalmany/vitest@^0.1.0',
          'evalmany@^0.1.0',
          'vitest@^5.0.3',
        ]);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(['29.7.0', '30.0.0'])(
    'plans matching Jest and globals majors for installed %s',
    async (version) => {
      const root = scratch();
      put(root, 'node_modules/jest/package.json', JSON.stringify({ version }));
      const result = await run(root, ['--yes', '--runner', 'jest', '--dry-run']);
      const major = version.split('.')[0];
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`jest@^${major}.0.0 @jest/globals@^${major}.0.0`);
    },
  );

  it('refuses a stale generated workflow for a live model, then removes it with --force', async () => {
    const root = scratch();
    expect((await run(root, ['--yes', '--model', 'openai'])).code).toBe(0);
    const before = files(root);
    const workflow = '.github/workflows/evalmany.yml';
    const conflict = await run(root, ['--yes', '--model', 'openai', '--no-replay']);
    expect(conflict.code).toBe(1);
    expect(conflict.stdout).toContain(`conflict  ${workflow}`);
    expect(conflict.stdout).toContain('live model');
    expect(conflict.stdout).not.toContain('No workflow');
    expect(files(root)).toEqual(before);
    const dry = await run(root, [
      '--yes',
      '--model',
      'openai',
      '--no-replay',
      '--force',
      '--dry-run',
    ]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain(`remove    ${workflow}`);
    expect(dry.stdout).toContain('+++ /dev/null');
    expect(dry.stdout).not.toContain('No workflow');
    expect(files(root)).toEqual(before);
    const forced = await run(root, ['--yes', '--model', 'openai', '--no-replay', '--force']);
    expect(forced.code).toBe(0);
    expect(forced.stdout).toContain(`removed   ${workflow}`);
    expect(existsSync(join(root, workflow))).toBe(false);
    expect((await run(root, ['--yes', '--model', 'openai', '--no-replay'])).code).toBe(0);
  });

  it('also removes a generated workflow when CI is set to none', async () => {
    const root = scratch();
    expect((await run(root, ['--yes'])).code).toBe(0);
    const before = files(root);
    const conflict = await run(root, ['--yes', '--ci', 'none']);
    expect(conflict.code).toBe(1);
    expect(conflict.stdout).toContain('conflict  .github/workflows/evalmany.yml');
    expect(files(root)).toEqual(before);
    expect((await run(root, ['--yes', '--ci', 'none', '--force'])).code).toBe(0);
    expect(existsSync(join(root, '.github/workflows/evalmany.yml'))).toBe(false);
  });

  it('marks a workflow with a SHA-256 of its exact generated content', async () => {
    const root = scratch();
    expect((await run(root, ['--yes'])).code).toBe(0);
    const text = readFileSync(join(root, '.github/workflows/evalmany.yml'), 'utf8');
    const newline = text.indexOf('\n');
    const body = text.slice(newline + 1);
    const hash = createHash('sha256').update(body, 'utf8').digest('hex');
    expect(text.slice(0, newline)).toBe(`# Generated by ${BRAND} init. SHA-256: ${hash}`);
  });

  it('refuses to remove a generated nested workflow whose line endings were edited', async () => {
    const root = scratch();
    mkdirSync(join(root, '.git'));
    const project = join(root, 'packages', 'demo');
    mkdirSync(project, { recursive: true });
    expect((await run(project, ['--yes'])).code).toBe(0);
    const path = join(root, PACKAGE_WORKFLOW);
    const changed = readFileSync(path, 'utf8').replaceAll('\n', '\r\n');
    writeFileSync(path, changed);
    const result = await run(project, ['--yes', '--ci', 'none', '--force']);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`conflict  ${PACKAGE_WORKFLOW}`);
    expect(result.stdout).toContain('edited');
    expect(readFileSync(path, 'utf8')).toBe(changed);
  });

  it.each([
    ['--ci', 'none'],
    ['--ci', 'none', '--force'],
    ['--ci', 'none', '--force', '--dry-run'],
    ['--model', 'openai', '--no-replay'],
    ['--model', 'openai', '--no-replay', '--force'],
  ])('refuses an edited generated workflow with %s', async (...args) => {
    const root = scratch();
    expect((await run(root, ['--yes'])).code).toBe(0);
    const path = '.github/workflows/evalmany.yml';
    const changed = `${readFileSync(join(root, path), 'utf8')}# user edit\n`;
    put(root, path, changed);
    const before = files(root);
    const result = await run(root, ['--yes', ...args]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`conflict  ${path}`);
    expect(result.stdout).toContain('edited');
    expect(result.stdout).toContain('manually');
    expect(result.stdout).not.toContain('No workflow');
    expect(result.stderr).not.toContain('Run again with --force');
    expect(result.stdout).not.toContain('+++ /dev/null');
    expect(files(root)).toEqual(before);
  });

  it.each([
    ['--ci', 'none'],
    ['--ci', 'none', '--force'],
    ['--ci', 'none', '--force', '--dry-run'],
    ['--model', 'openai', '--no-replay'],
    ['--model', 'openai', '--no-replay', '--force'],
  ])('refuses an unmarked look-alike workflow with %s', async (...args) => {
    const root = scratch();
    const path = '.github/workflows/evalmany.yml';
    put(
      root,
      path,
      `name: evalmany\non: pull_request\npermissions:\n  contents: read\njobs:\n  comment:\n    steps:\n      - uses: ${ACTION_REPOSITORY}@${SHA}\n# custom\n`,
    );
    const before = files(root);
    const result = await run(root, ['--yes', ...args]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`conflict  ${path}`);
    expect(result.stdout).toContain('unrecognized');
    expect(result.stdout).toContain('manually');
    expect(result.stdout).not.toContain('No workflow');
    expect(result.stderr).not.toContain('Run again with --force');
    expect(result.stdout).not.toContain('+++ /dev/null');
    expect(files(root)).toEqual(before);
  });

  it.each([
    ['missing marker', (text: string) => text.slice(text.indexOf('\n') + 1), 'unrecognized'],
    [
      'changed hash',
      (text: string) => text.replace(/SHA-256: [a-f0-9]{64}/, `SHA-256: ${'0'.repeat(64)}`),
      'edited',
    ],
    ['truncated marker', (text: string) => text.slice(0, text.indexOf('\n')), 'edited'],
  ])(
    'refuses a workflow with a %s even with --force',
    async (_description, edit, classification) => {
      const root = scratch();
      expect((await run(root, ['--yes'])).code).toBe(0);
      const path = '.github/workflows/evalmany.yml';
      put(root, path, edit(readFileSync(join(root, path), 'utf8')));
      const before = files(root);
      const result = await run(root, ['--yes', '--ci', 'none', '--force']);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain(classification);
      expect(result.stdout).toContain('manually');
      expect(files(root)).toEqual(before);
    },
  );

  it('never removes an unrecognized workflow, even with --force', async () => {
    const root = scratch();
    const path = '.github/workflows/evalmany.yml';
    put(root, path, 'name: evalmany\non: pull_request\npermissions:\n  contents: read\n# custom\n');
    const before = files(root);
    const result = await run(root, ['--yes', '--model', 'openai', '--no-replay', '--force']);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`conflict  ${path}`);
    expect(result.stdout).toContain('manually');
    expect(result.stdout).not.toContain('No workflow');
    expect(result.stderr).not.toContain('Run again with --force');
    expect(files(root)).toEqual(before);
  });

  it('asks only unanswered questions, and --yes never asks', async () => {
    const root = scratch();
    const asked: string[] = [];
    const result = await run(root, ['--runner', 'node-test', '--pm', 'npm'], {
      prompt: async (question) => {
        asked.push(question);
        if (question === 'Model client') return 'openai';
        if (question === 'Replay model calls') return 'no';
        if (question === 'CI') return 'none';
        return 'no';
      },
    });
    expect(result.code).toBe(0);
    expect(asked).toEqual(['Model client', 'Replay model calls', 'CI', 'Install dependencies']);
    expect(files(root)['evals/example.eval.test.mjs']).toContain('OPENROUTER_API_KEY');
    const second = await run(scratch(), ['--yes'], {
      prompt: async () => {
        throw new Error('must not prompt');
      },
    });
    expect(second.code).toBe(0);
  });

  it('omits a workflow for a live model even if CI is selected', async () => {
    const root = scratch();
    const result = await run(root, ['--yes', '--model', 'ai-sdk', '--no-replay']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('No workflow');
    expect(result.stdout).toContain('Every run calls the provider and can cost money.');
    expect(files(root)['evals/example.eval.test.mjs']).toContain(
      'createGateway({ apiKey, fetch: modelFetch })',
    );
    expect(existsSync(join(root, '.github'))).toBe(false);
  });

  it.each(['openai', 'ai-sdk'])('uses an explicit record switch for %s replay', async (model) => {
    const root = scratch();
    const result = await run(root, ['--yes', '--model', model]);
    expect(result.code).toBe(0);
    const example = files(root)['evals/example.eval.test.mjs'] ?? '';
    expect(result.stdout).toMatch(
      /EVALMANY_RECORD=auto.*missing.*EVALMANY_RECORD=1.*refresh.*cost money/,
    );
    expect(result.stdout).toContain(
      model === 'ai-sdk' ? 'AI_GATEWAY_API_KEY' : 'OPENROUTER_API_KEY',
    );
    expect(result.stdout).toContain('@evalmany/replay@^0.1.0');
    if (model === 'ai-sdk') {
      expect(example).toContain('AI_GATEWAY_API_KEY');
      expect(example).toContain('aiSdkModel({ model: gateway(MODEL) })');
      expect(result.stdout).toContain('ai@^7.0.4');
    } else {
      expect(example).toContain('OPENROUTER_API_KEY');
      expect(example).toContain('https://openrouter.ai/api/v1');
    }
  });
});

describe('detection', () => {
  it('uses packageManager before locks and the launcher; ambiguous locks need --pm', async () => {
    const root = scratch();
    put(root, 'package.json', '{"packageManager":"yarn@4.1.0"}');
    put(root, 'pnpm-lock.yaml', '');
    put(root, 'package-lock.json', '{}');
    expect((await run(root, ['--yes', '--dry-run'], { launcher: 'bun/1.0' })).stdout).toContain(
      'yarn (packageManager)',
    );
    put(root, 'package.json', '{}');
    const conflict = await run(root, ['--yes']);
    expect(conflict.code).toBe(2);
    expect(conflict.stderr).toContain('multiple lockfiles');
    expect((await run(root, ['--yes', '--pm', 'npm', '--dry-run'])).code).toBe(0);
  });

  it('falls back to the package-manager launcher, then npm', async () => {
    const root = scratch();
    expect(
      (await run(root, ['--yes', '--dry-run'], { launcher: 'pnpm/12.16.1 npm/?' })).stdout,
    ).toContain('pnpm (launcher)');
    expect((await run(root, ['--yes', '--dry-run'])).stdout).toContain('npm (default)');
  });

  it('detects the workspace manager at the Git root before nearer lockfiles', async () => {
    const root = scratch();
    mkdirSync(join(root, '.git'));
    put(root, 'package.json', '{"packageManager":"pnpm@12.16.1"}');
    put(root, 'apps/demo/package-lock.json', '{}');
    const result = await run(join(root, 'apps/demo'), ['--yes', '--dry-run']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('pnpm (packageManager)');
  });

  it.each(['node-test', 'vitest', 'jest'])('detects the declared %s adapter', async (runner) => {
    const root = scratch();
    put(
      root,
      'package.json',
      JSON.stringify({
        type: 'module',
        devDependencies: { [`@evalmany/${runner}`]: '^0.1.0' },
      }),
    );
    put(root, 'evals/billing.eval.test.ts', '// existing eval\n');
    const result = await run(root, ['--yes', '--pm', 'npm']);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`^Detected: npm \\(--pm\\), ${runner},`));
    if (runner === 'node-test') {
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      expect(pkg.scripts.eval).toContain('node --test');
      expect(pkg.scripts.eval).toContain('--test-reporter-destination=eval-results/node-test.tap');
      expect(readFileSync(join(root, '.github/workflows/evalmany.yml'), 'utf8')).toContain(
        '_check-replay node-test "$HEAD_EXIT" eval-results/node-test.tap',
      );
      const install = result.stdout.split('\n').find((line) => line.startsWith('install '));
      expect(install).toContain('@evalmany/node-test@');
      expect(install).not.toMatch(/vitest|jest/);
    }
  });

  it('requires a runner choice for two declared adapters unless stronger evidence decides', async () => {
    const root = scratch();
    put(
      root,
      'package.json',
      JSON.stringify({
        dependencies: { '@evalmany/node-test': '^0.1.0', '@evalmany/vitest': '^0.1.0' },
      }),
    );
    const args = ['--yes', '--pm', 'npm', '--dry-run'];
    const ambiguous = await run(root, args);
    expect(ambiguous.code).toBe(2);
    expect(ambiguous.stderr).toContain('choose --runner');
    expect((await run(root, [...args, '--runner', 'node-test'])).code).toBe(0);
    put(root, 'vitest.config.ts', '');
    expect((await run(root, args)).stdout).toMatch(/^Detected: npm \(--pm\), vitest,/);
  });

  it.each([
    { declared: true, runner: 'node-test', reported: 'node-test,' },
    { declared: false, runner: 'vitest', reported: 'vitest 4.1.12 (installed),' },
  ])(
    'ignores hoisted runners as detection signals (adapter declared: $declared)',
    async ({ declared, runner, reported }) => {
      const root = scratch();
      mkdirSync(join(root, '.git'));
      put(root, 'node_modules/vitest/package.json', '{"version":"4.1.12"}');
      if (!declared) put(root, 'node_modules/jest/package.json', '{"version":"30.0.0"}');
      const project = join(root, 'apps/demo');
      put(
        project,
        'package.json',
        declared ? '{"devDependencies":{"@evalmany/node-test":"^0.1.0"}}' : '{}',
      );
      const result = await run(project, ['--yes', '--pm', 'npm', '--ci', 'none', '--dry-run']);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`Detected: npm (--pm), ${reported}`);
      expect(result.stdout.split('\n').find((line) => line.startsWith('install '))).toContain(
        `@evalmany/${runner}@`,
      );
    },
  );

  it('checks a runner installed at the workspace root', async () => {
    const root = scratch();
    mkdirSync(join(root, '.git'));
    put(root, 'apps/demo/package.json', '{"devDependencies":{"vitest":"^4"}}');
    put(root, 'node_modules/vitest/package.json', '{"version":"4.1.11"}');
    const result = await run(join(root, 'apps/demo'), ['--yes']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('4.1.11');
  });

  it.each(['vitest', 'jest'] as const)(
    'uses the peer ranges declared by @evalmany/%s',
    (runner) => {
      const manifest = JSON.parse(
        readFileSync(new URL(`../../${runner}/package.json`, import.meta.url), 'utf8'),
      );
      expect(FLOORS[runner].map((floor) => `^${floor.join('.')}`).join(' || ')).toBe(
        manifest.peerDependencies[runner],
      );
    },
  );

  it.each([
    ['vitest', '4.1.11', 1],
    ['vitest', '4.1.12', 0],
    ['vitest', '5.0.2', 1],
    ['vitest', '5.0.3', 0],
    ['vitest', '6.0.0', 1],
    ['vitest', '5.0.3-beta.1', 1],
    ['jest', '29.0.0', 0],
    ['jest', '30.0.0', 0],
    ['jest', '31.0.0', 1],
  ])('checks the installed %s %s against the adapter peer range', async (runner, version, code) => {
    const root = scratch();
    put(root, `node_modules/${runner}/package.json`, JSON.stringify({ version }));
    expect((await run(root, ['--yes', '--runner', runner, '--dry-run'])).code).toBe(code);
  });

  it('detects an existing test extension, tsconfig, and the Jest CommonJS default', async () => {
    const fromTest = scratch();
    put(fromTest, 'src/app.test.cts', '');
    expect((await run(fromTest, ['--yes', '--runner', 'node-test'])).code).toBe(0);
    expect(existsSync(join(fromTest, 'evals/example.eval.test.cts'))).toBe(true);
    const fromTs = scratch();
    put(fromTs, 'tsconfig.json', '{}');
    expect((await run(fromTs, ['--yes'])).code).toBe(0);
    expect(existsSync(join(fromTs, 'evals/example.eval.test.ts'))).toBe(true);
    const jest = scratch();
    put(jest, 'jest.config.cjs', '');
    expect((await run(jest, ['--yes'])).code).toBe(0);
    expect(existsSync(join(jest, 'evals/example.eval.test.js'))).toBe(true);
  });
});

describe('a package.json that cannot be read', () => {
  it.each([
    ['empty', ''],
    ['with a trailing comma', '{"name":"demo",}'],
  ])('names the file when it is %s', async (_name, text) => {
    const root = scratch();
    put(root, 'package.json', text);
    const result = await run(root, ['--yes', '--dry-run']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`evalmany: ${join(root, 'package.json')}: not valid JSON (`);
  });

  it('names the file when it is a folder', async () => {
    const root = scratch();
    mkdirSync(join(root, 'package.json'));
    const result = await run(root, ['--yes', '--dry-run']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`${join(root, 'package.json')}: cannot be read (EISDIR`);
  });

  it('names a file above the project', async () => {
    const root = scratch();
    mkdirSync(join(root, '.git'));
    put(root, 'package.json', '{');
    put(root, 'apps/demo/package.json', '{}');
    const result = await run(join(root, 'apps/demo'), ['--yes', '--dry-run']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`${join(root, 'package.json')}: not valid JSON (`);
  });

  it('names the file of an installed runner', async () => {
    const root = scratch();
    put(root, 'node_modules/vitest/package.json', '');
    const result = await run(root, ['--yes', '--runner', 'vitest', '--dry-run']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      `${join(root, 'node_modules', 'vitest', 'package.json')}: not valid JSON (`,
    );
  });

  it('accepts a byte order mark, as npm does, and keeps it', async () => {
    const root = scratch();
    put(root, 'package.json', '\uFEFF{"name":"demo"}\n');
    const result = await run(root, ['--yes']);
    expect(result.code).toBe(0);
    const text = readFileSync(join(root, 'package.json'), 'utf8');
    expect(text.startsWith('\uFEFF{')).toBe(true);
    expect(JSON.parse(text.slice(1)).scripts).toBeTypeOf('object');
  });
});

describe('preserving edits', () => {
  it.each([false, true])(
    'preserves a manifest edited during a prompt (force=%s)',
    async (force) => {
      const root = scratch();
      put(root, 'package.json', '{}\n');
      const edited = '{"description":"saved during prompt"}\n';
      const result = await run(root, force ? ['--force'] : [], {
        prompt: async (question, _choices, fallback) => {
          if (question === 'Install dependencies') put(root, 'package.json', edited);
          return fallback;
        },
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('package.json changed since planning; rerun evalmany init');
      expect(files(root)).toEqual({ 'package.json': edited });
    },
  );

  it('rejects every shared write conflict before any removal or replacement', async () => {
    const rows: {
      name: string;
      action: 'create' | 'update' | 'unchanged' | 'remove';
      before: string | null;
      current: string | null;
    }[] = JSON.parse(
      readFileSync(
        new URL('../../../spec/fixtures/init/write-conflicts.json', import.meta.url),
        'utf8',
      ),
    );
    for (const row of rows) {
      const root = scratch();
      put(root, 'obsolete', 'old');
      if (row.current !== null) put(root, 'target', row.current);
      const before = files(root);
      await expect(
        writePlan([
          {
            path: join(root, 'obsolete'),
            display: 'obsolete',
            action: 'remove',
            before: 'old',
            after: '',
          },
          {
            path: join(root, 'output'),
            display: 'output',
            action: 'create',
            before: undefined,
            after: 'new',
          },
          {
            path: join(root, 'target'),
            display: 'target',
            action: row.action,
            before: row.before ?? undefined,
            after: row.before ?? 'new',
          },
        ]),
        row.name,
      ).rejects.toThrow('target changed since planning; rerun evalmany init');
      expect(files(root), row.name).toEqual(before);
    }
  });

  it('preserves tabs, CRLF, unrelated values and the absence of a final newline', () => {
    const text = '{\r\n\t"name": "x",\r\n\t"scripts": {\r\n\t\t"test": "run"\r\n\t}\r\n}';
    const result = packageScripts(
      text,
      { eval: 'jest evals', 'eval:report': 'evalmany report eval-results' },
      false,
    );
    expect(result.conflicts).toEqual([]);
    expect(result.text.endsWith('\n')).toBe(false);
    expect(result.text.replaceAll('\r\n', '')).not.toContain('\n');
    expect(result.text).toContain('\r\n\t\t"eval":');
    expect(JSON.parse(result.text).scripts).toEqual({
      test: 'run',
      eval: 'jest evals',
      'eval:report': 'evalmany report eval-results',
    });
  });

  it.each(['{"scripts":{},"scripts":{}}', '{"scripts":{"eval":"one","eval":"two"}}'])(
    'refuses ambiguous duplicate package keys without writing',
    async (text) => {
      const root = scratch();
      put(root, 'package.json', text);
      const result = await run(root, ['--yes']);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('duplicate key');
      expect(files(root)).toEqual({ 'package.json': text });
    },
  );

  it.each([
    '{"name":"example","devDependencies":{"vitest":"^4","vitest":"^5"}}',
    '{"name":"example","nested":[{"a":1,"a":2}]}',
    '{"name":"example","nested":{"a":1,"\\u0061":2}}',
    `{"name":"example","nested":${'{"x":'.repeat(5000)}{"a":1,"a":2}${'}'.repeat(5000)}}`,
  ])('refuses nested duplicate manifest keys even with --force', async (text) => {
    for (const force of [false, true]) {
      const root = scratch();
      put(root, 'package.json', text);
      const result = await run(root, ['--yes', ...(force ? ['--force'] : [])]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('duplicate key');
      expect(files(root)).toEqual({ 'package.json': text });
    }
  });

  it('edits a deeply nested manifest without a recursive scan', () => {
    const text = `{"nested":${'{"x":'.repeat(5000)}0${'}'.repeat(5000)}}`;
    expect(JSON.parse(packageScripts(text, { eval: 'test' }, false).text).scripts.eval).toBe(
      'test',
    );
  });

  it('implements the shared gitignore rows and retains final newline style', () => {
    const rows: { text: string; ignored: boolean }[] = JSON.parse(
      readFileSync(new URL('../../../spec/fixtures/init/gitignore.json', import.meta.url), 'utf8'),
    );
    for (const row of rows) expect(ignoresResults(row.text), row.text).toBe(row.ignored);
    expect(updateGitignore('node_modules/\r\n')).toBe('node_modules/\r\neval-results/\r\n');
    expect(updateGitignore('node_modules/')).toBe('node_modules/\neval-results/');
  });

  it('refuses an unreadable target and removes staged files before any writes', async () => {
    const root = scratch();
    const first = join(root, 'first');
    const blocked = join(root, 'blocked');
    mkdirSync(blocked);
    await expect(
      writePlan([
        { path: first, display: 'first', action: 'create', before: undefined, after: 'first' },
        { path: blocked, display: 'blocked', action: 'create', before: undefined, after: 'second' },
      ]),
    ).rejects.toThrow('init write failed for blocked; nothing written');
    expect(existsSync(first)).toBe(false);
    expect(readdirSync(root).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('checks every target before removing a workflow', async () => {
    const root = scratch();
    const workflow = join(root, 'workflow.yml');
    const blocked = join(root, 'blocked');
    put(root, 'workflow.yml', 'old');
    mkdirSync(blocked);
    await expect(
      writePlan([
        { path: workflow, display: 'workflow.yml', action: 'remove', before: 'old', after: '' },
        { path: blocked, display: 'blocked', action: 'create', before: undefined, after: 'new' },
      ]),
    ).rejects.toThrow('init write failed for blocked; nothing written');
    expect(readFileSync(workflow, 'utf8')).toBe('old');
    expect(readdirSync(root).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('does not remove a workflow that changed after planning', async () => {
    const root = scratch();
    const workflow = join(root, 'workflow.yml');
    const output = join(root, 'output');
    put(root, 'workflow.yml', 'edited after planning');
    await expect(
      writePlan([
        { path: workflow, display: 'workflow.yml', action: 'remove', before: 'planned', after: '' },
        { path: output, display: 'output', action: 'create', before: undefined, after: 'new' },
      ]),
    ).rejects.toThrow('workflow.yml changed since planning; rerun evalmany init');
    expect(readFileSync(workflow, 'utf8')).toBe('edited after planning');
    expect(existsSync(output)).toBe(false);
    expect(readdirSync(root).some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it.each([
    ['create', undefined, Buffer.from('concurrent entry')],
    ['update', '\uFFFD', Buffer.of(0xff)],
    ['remove', 'old', Buffer.from('edited before unlink')],
  ] as const)('does not clobber a late change to a %s target', async (action, before, edited) => {
    const root = scratch();
    const target = join(root, 'target');
    const last = join(root, 'last');
    if (before !== undefined) writeFileSync(target, before);
    writeSeam.before.lstat = (path) => {
      if (path === last) writeFileSync(target, edited);
    };
    await expect(
      writePlan([
        { path: target, display: 'target', action, before, after: 'new' },
        { path: last, display: 'last', action: 'create', before: undefined, after: 'last' },
      ]),
    ).rejects.toThrow(/target.*(changed since planning|not UTF-8)/);
    expect(readFileSync(target)).toEqual(edited);
    expect(readdirSync(root)).toEqual(['target']);
  });

  it.each(['package.json', '.gitignore'])(
    'rejects ill-formed UTF-8 in %s at planning',
    async (name) => {
      const root = scratch();
      const bytes = Buffer.concat([
        Buffer.from('{"description":"'),
        Buffer.of(0xff),
        Buffer.from('"}'),
      ]);
      writeFileSync(join(root, name), bytes);
      const result = await run(root, ['--yes', '--force']);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`${name}: not UTF-8`);
      expect(readFileSync(join(root, name))).toEqual(bytes);
      expect(readdirSync(root)).toEqual([name]);
    },
  );

  it('does not delete a draft that refused exclusive open', async () => {
    const root = scratch();
    const target = join(root, 'target');
    let occupied = '';
    writeSeam.before.open = (path) => {
      occupied = path;
      writeFileSync(path, 'not owned by init');
    };
    const row: FilePlan = {
      path: target,
      display: 'target',
      action: 'create',
      before: undefined,
      after: 'new',
    };
    await expect(writePlan([row])).rejects.toThrow('EEXIST');
    expect(readFileSync(occupied, 'utf8')).toBe('not owned by init');
    expect(existsSync(target)).toBe(false);
  });

  it('does not fall back to replacing writes or install when hard links are unsupported', async () => {
    const root = scratch();
    writeSeam.before.link = () => {
      throw new Error('hard links unavailable');
    };
    const install = vi.fn(async () => {});
    const result = await run(root, ['--yes', '--force', '--install'], { install });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('hard links unavailable');
    expect(install).not.toHaveBeenCalled();
    expect(files(root)).toEqual({});
  });

  it.each([false, true])(
    'reports an owned draft left after publication (rename fails=%s)',
    async (fail) => {
      const root = scratch();
      const existing = join(root, 'existing');
      const target = join(root, 'target');
      writeFileSync(existing, 'old');
      const cleanup = new Error('injected unlink failure');
      const primary = new Error('injected rename failure');
      let left = '';
      writeSeam.before.unlink = (path) => {
        if (dirname(path) === root && path.includes('.target.')) {
          left = path;
          throw cleanup;
        }
      };
      if (fail) {
        writeSeam.before.rename = (path) => {
          if (path === existing) throw primary;
        };
      }
      const pending = writePlan([
        { path: target, display: 'target', action: 'create', before: undefined, after: 'new' },
        { path: existing, display: 'existing', action: 'update', before: 'old', after: 'updated' },
      ]);
      await expect(pending).rejects.toMatchObject({ cause: fail ? primary : cleanup });
      await expect(pending).rejects.toThrow(
        `already written: target${fail ? '' : ', existing'}; could not remove temporary files: ${left}`,
      );
      expect(readFileSync(target, 'utf8')).toBe('new');
      expect(readFileSync(left, 'utf8')).toBe('new');
      expect(readFileSync(existing, 'utf8')).toBe(fail ? 'old' : 'updated');
    },
  );
});

describe('generated workflows', () => {
  it('uses the Git-root workflow for a nested project and the root pnpm version', async () => {
    const root = scratch();
    mkdirSync(join(root, '.git'));
    put(root, 'package.json', '{"packageManager":"pnpm@12.16.1"}');
    put(root, 'apps/demo/package.json', '{}');
    const result = await run(join(root, 'apps/demo'), ['--yes', '--runner', 'node-test']);
    expect(result.code).toBe(0);
    const text = readFileSync(join(root, APP_WORKFLOW), 'utf8');
    const workflow = parseYaml(text);
    const steps = workflow.jobs.compare.steps as {
      uses?: string;
      with?: unknown;
      name?: string;
      'working-directory'?: string;
      env?: Record<string, string>;
    }[];
    const setup = steps.find((step) => step.uses?.startsWith('pnpm/action-setup@'));
    expect(setup?.with).toBeUndefined();
    const base = steps.find((step) => step.name === 'Install the base');
    expect(base?.['working-directory']).toBe('.evalmany-base');
    expect(base?.env?.['PROJECT']).toBe('apps/demo');
    expect(base?.env?.['WORKFLOW']).toBe(APP_WORKFLOW);
  });

  it('pins the nested project pnpm version when the root has no packageManager', async () => {
    const root = scratch();
    mkdirSync(join(root, '.git'));
    put(root, 'package.json', '{}');
    put(root, 'apps/demo/package.json', '{"packageManager":"pnpm@9.15.0"}');
    expect((await run(join(root, 'apps/demo'), ['--yes', '--runner', 'node-test'])).code).toBe(0);
    const text = readFileSync(join(root, APP_WORKFLOW), 'utf8');
    const steps = parseYaml(text).jobs.compare.steps as { uses?: string; with?: unknown }[];
    const setup = steps.find((step) => step.uses?.startsWith('pnpm/action-setup@'));
    expect(setup?.with).toEqual({ version: '9.15.0' });
  });

  it.each(['npm', 'pnpm', 'yarn', 'bun'])(
    'pins actions, isolates comments and replays before the base with %s',
    async (pm) => {
      const root = scratch();
      const result = await run(root, ['--yes', '--pm', pm]);
      expect(result.code).toBe(0);
      const content = files(root)['.github/workflows/evalmany.yml'] ?? '';
      const workflow = parseYaml(content);
      expect(workflow.permissions).toEqual({ contents: 'read' });
      expect(workflow.on).toEqual({
        pull_request: { types: ['opened', 'synchronize', 'reopened', 'labeled', 'unlabeled'] },
      });
      const compare = workflow.jobs.compare.steps as {
        uses?: string;
        name?: string;
        run?: string;
        with?: Record<string, unknown>;
        env?: Record<string, string>;
      }[];
      const comment = workflow.jobs.comment.steps as {
        uses?: string;
        with?: Record<string, unknown>;
      }[];
      expect(compare.findIndex((step) => step.name === 'Replay the head evals')).toBeLessThan(
        compare.findIndex((step) => step.name === 'Replay the base evals'),
      );
      expect(compare.some((step) => step.run?.includes('--fail-on-regression'))).toBe(true);
      expect(
        compare.find((step) => step.name === 'Compare with the base')?.env?.[
          'ALLOW_DATASET_CHANGE'
        ],
      ).toBe(`\${{ contains(github.event.pull_request.labels.*.name, 'dataset-change') }}`);
      expect(comment.every((step) => !step.uses?.startsWith('actions/checkout'))).toBe(true);
      expect(comment.at(-1)?.uses).toBe(`${ACTION_REPOSITORY}@${SHA}`);
      expect(content).not.toMatch(/API_KEY|pull_request_target/);
      for (const step of [...compare, ...comment])
        if (step.uses) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    },
  );
});

it.each([
  ['applications/api', 'services/api'],
  ['my app', 'my.app'],
])('keeps workflows owned by %s separate from %s', async (first, second) => {
  const root = scratch();
  mkdirSync(join(root, '.git'));
  const one = join(root, first);
  const two = join(root, second);
  expect((await run(one, ['--yes'])).code).toBe(0);
  const directory = join(root, '.github/workflows');
  const [filename] = readdirSync(directory);
  const path = join(directory, filename ?? '');
  const before = readFileSync(path, 'utf8');
  expect((await run(two, ['--yes', '--ci', 'none', '--force'])).code).toBe(0);
  expect(readFileSync(path, 'utf8')).toBe(before);
  expect((await run(two, ['--yes'])).code).toBe(0);
  expect(readdirSync(directory)).toHaveLength(2);
  expect((await run(two, ['--yes', '--ci', 'none', '--force'])).code).toBe(0);
  expect(readFileSync(path, 'utf8')).toBe(before);
});

it.each([false, true])(
  'retires only an unedited old runner example, edited: %s',
  async (edited) => {
    const root = scratch();
    expect((await run(root, ['--yes', '--runner', 'jest'])).code).toBe(0);
    const old = join(root, 'evals/example.eval.test.js');
    if (edited) writeFileSync(old, `${readFileSync(old, 'utf8')}\n// user edit\n`);
    const before = files(root);
    const result = await run(root, ['--yes', '--runner', 'vitest', '--force']);
    expect(result.code).toBe(edited ? 1 : 0);
    expect(result.stdout).toContain('evals/example.eval.test.js');
    if (edited) {
      expect(result.stderr).toContain('manually');
      expect(files(root)).toEqual(before);
    } else {
      expect(readdirSync(join(root, 'evals'))).toEqual(['example.eval.test.mjs']);
      expect(readFileSync(join(root, 'package.json'), 'utf8')).toContain('vitest run evals');
    }
  },
);

it.each([
  ['commonjs', 'mjs'],
  ['module', 'cjs'],
])('keeps an older Jest example in a %s project (.%s)', async (type, suffix) => {
  const root = scratch();
  const name = `example.eval.test.${suffix}`;
  put(root, 'package.json', JSON.stringify({ type, devDependencies: { jest: '^29.7.0' } }));
  put(root, 'app.test.js', '// Existing test outside evals\n');
  put(root, `evals/${name}`, '// My example\n');
  const result = await run(root, ['--yes', '--force', '--ci', 'none']);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain(`kept      evals/${name}`);
  expect(readdirSync(join(root, 'evals'))).toEqual([name]);
  expect(readFileSync(join(root, 'evals', name), 'utf8')).toBe('// My example\n');
});

it.each([
  ['commonjs', '^7.0.4', undefined, 1],
  ['commonjs', '^6.0.214 || ^7.0.4', '7.0.4', 1],
  ['commonjs', '^6.0.214', '6.0.214', 0],
  ['module', '^7.0.4', '7.0.4', 0],
] as const)(
  'checks the AI SDK in a %s Jest project (%s, installed=%s)',
  async (type, ai, installed, status) => {
    const root = scratch();
    const manifest = JSON.stringify({ type, devDependencies: { jest: '^29.7.0', ai } });
    put(root, 'package.json', manifest);
    if (installed)
      put(root, 'node_modules/ai/package.json', JSON.stringify({ version: installed }));
    const before = files(root);
    const result = await run(root, ['--yes', '--model', 'ai-sdk']);
    expect(result.code, result.stderr).toBe(status);
    if (status === 1) {
      expect(result.stderr).toContain('ai@^6.0.214');
      expect(result.stderr).toContain('--model openai');
      expect(files(root)).toEqual(before);
    } else {
      expect(existsSync(join(root, 'evals/example.eval.test.js'))).toBe(true);
      expect(result.stdout.match(/^install +.*$/m)?.[0]).not.toMatch(/\bai@/);
    }
  },
);

describe('what a new project does after init', () => {
  it.each(['npm', 'pnpm', 'yarn', 'bun'] as const)(
    'gives unchanged for every row after the install of %s wrote a lockfile, and still installs',
    async (pm) => {
      const lock = {
        npm: 'package-lock.json',
        pnpm: 'pnpm-lock.yaml',
        yarn: 'yarn.lock',
        bun: 'bun.lock',
      };
      const root = scratch();
      mkdirSync(join(root, '.git'));
      put(root, 'package.json', '{"name":"x","private":true}\n');
      const install = vi.fn(async () => put(root, lock[pm], '{}\n'));
      const args = ['--yes', '--pm', pm, '--runner', 'vitest', '--install'];
      expect((await run(root, args, { install })).code).toBe(0);
      const after = files(root);

      const again = await run(root, args, { install });

      expect(again.code).toBe(0);
      expect(again.stdout.match(/^(create|update|conflict|kept|remove) /gm)).toBeNull();
      expect(files(root)).toEqual(after);
      expect(install).toHaveBeenCalledTimes(2);
    },
  );

  it.each([[[]], [['--force']]])('keeps an eval that the user edited, with %j', async (force) => {
    const root = scratch();
    put(root, 'package.json', '{"name":"x","private":true}\n');
    const args = ['--yes', '--pm', 'npm', '--runner', 'vitest'];
    expect((await run(root, args)).code).toBe(0);
    const path = 'evals/example.eval.test.mjs';
    const edited = `${readFileSync(join(root, path), 'utf8')}// mine\n`;
    put(root, path, edited);

    const again = await run(root, [...args, ...force]);

    expect(again.code).toBe(0);
    expect(again.stdout).toContain(
      `kept      ${path}  your file; delete it and run init again for a new example\n`,
    );
    expect(readFileSync(join(root, path), 'utf8')).toBe(edited);
  });

  it('ends with the next command when it installed nothing', async () => {
    const root = scratch();
    const args = ['--yes', '--pm', 'pnpm', '--runner', 'vitest'];
    expect((await run(root, [...args, '--dry-run'])).stdout).not.toContain('Next:');

    const plain = await run(root, args);
    const installed = await run(root, [...args, '--install'], { install: async () => {} });

    expect(plain.stdout.endsWith('Next: run the install command above, then pnpm run eval\n')).toBe(
      true,
    );
    expect(installed.stdout).not.toContain('Next:');
  });
});
