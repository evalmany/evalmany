import { spawnSync } from 'node:child_process';
import type * as Fs from 'node:fs';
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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { checkRuntime } from '../src/commands/doctor/environment.js';
import { isPrerelease, satisfies } from '../src/commands/doctor/range.js';
import type { Syntax } from '../src/commands/init/options.js';
import { scripts } from '../src/commands/init/plan.js';
import { NODE_TEST_TAP_FLAGS } from '../src/commands/node-test-report.js';
import type { Io } from '../src/commands/output.js';
import { symlinkForTest } from './helpers.js';

// A folder that the process may not read: `readdirSync` fails for a path with `locked` in it.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    statSync: ((...args: Parameters<typeof fs.statSync>) => {
      // A pipe: not a regular file, and a read would block.
      if (String(args[0]).endsWith('pipe.json'))
        return { isFile: () => false, isDirectory: () => false };
      return fs.statSync(...args);
    }) as typeof fs.statSync,
    readdirSync: ((...args: Parameters<typeof fs.readdirSync>) => {
      if (String(args[0]).includes('locked'))
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return fs.readdirSync(...args);
    }) as typeof fs.readdirSync,
  };
});

const SHA = '0123456789abcdef0123456789abcdef01234567';
const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/doctor.json', import.meta.url), 'utf8'),
) as {
  runStarted: unknown;
  cassette: unknown;
  rows: {
    name: string;
    files: Record<string, string>;
    links?: Record<string, string>;
    dir?: string;
    git?: boolean;
    args: string[];
    expect: Record<string, [string, string]>;
    absent?: string[];
  }[];
};

const folders: string[] = [];
const home = process.cwd();
afterEach(() => {
  process.chdir(home);
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function scratch(files: Record<string, string> = {}): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-doctor-')));
  folders.push(folder);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  return folder;
}

/** A project whose `node_modules` holds the packages, as `[name, version, extra fields]`. */
function install(root: string, packages: [string, string, Record<string, unknown>?][]): void {
  for (const [name, version, extra] of packages) {
    const file = join(root, 'node_modules', name, 'package.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ name, version, ...extra }));
  }
}

async function doctor(root: string, args: string[] = [], extra: Partial<Io> = {}) {
  let stdout = '';
  let stderr = '';
  const code = await main(['doctor', '--dir', root, '--format', 'json', ...args], {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    actionCommit: SHA,
    ...extra,
  });
  return { code, stdout, stderr };
}

async function checks(root: string, args: string[] = [], extra: Partial<Io> = {}) {
  const result = await doctor(root, args, extra);
  const report = JSON.parse(result.stdout) as {
    status: string;
    checks: { name: string; status: string; message: string; fix?: string }[];
  };
  return { ...result, report, byName: new Map(report.checks.map((check) => [check.name, check])) };
}

async function init(root: string, args: string[] = []) {
  const code = await main(['init', '--dir', root, '--yes', ...args], {
    stdout: () => undefined,
    stderr: () => undefined,
    actionCommit: SHA,
  });
  expect(code).toBe(0);
}

describe('evalmany doctor on the shared rows', () => {
  it.for(fixture.rows)('$name', async (row, { skip }) => {
    const text = (value: string) =>
      value
        .replaceAll('$run', JSON.stringify(fixture.runStarted))
        .replaceAll('$cassette', JSON.stringify(fixture.cassette));
    const root = scratch(
      Object.fromEntries(Object.entries(row.files).map(([k, v]) => [k, text(v)])),
    );
    for (const [path, target] of Object.entries(row.links ?? {}))
      symlinkForTest(target, join(root, path), 'file', skip);
    if (row.git) expect(spawnSync('git', ['init', '-q'], { cwd: root }).status).toBe(0);
    process.chdir(root);
    const { byName } = await checks(row.dir ? join(root, row.dir) : root, row.args);
    for (const [name, [status, fragment]] of Object.entries(row.expect)) {
      expect(byName.get(name)).toMatchObject({ status });
      expect(byName.get(name)?.message).toContain(fragment);
    }
    for (const name of row.absent ?? []) expect(byName.has(name)).toBe(false);
  });
});

describe('evalmany doctor packages', () => {
  const core: [string, string] = ['@evalmany/core', '0.1.0'];

  it('accepts installed packages that share a version and meet their peers', async () => {
    const root = scratch({ 'package.json': '{}' });
    install(root, [
      core,
      [
        '@evalmany/vitest',
        '0.1.0',
        { peerDependencies: { '@evalmany/core': '^0.1.0', vitest: '^4.1.12 || ^5.0.3' } },
      ],
      ['vitest', '5.0.5'],
    ]);
    const { byName } = await checks(root);
    expect(byName.get('packages')).toMatchObject({ status: 'ok' });
  });

  it('fails when the versions differ, and names both', async () => {
    const root = scratch({ 'package.json': '{}' });
    install(root, [core, ['@evalmany/node-test', '0.2.0']]);
    const { byName, code } = await checks(root);
    expect(code).toBe(1);
    const found = byName.get('packages');
    expect(found).toMatchObject({ status: 'fail' });
    expect(found?.message).toContain('@evalmany/core 0.1.0');
    expect(found?.message).toContain('@evalmany/node-test 0.2.0');
    expect(found?.fix).toBeTruthy();
  });

  it('fails when a peer is out of range or missing, but not an optional peer', async () => {
    const root = scratch({ 'package.json': '{}' });
    install(root, [
      core,
      [
        '@evalmany/jest',
        '0.1.0',
        {
          peerDependencies: {
            jest: '^29.0.0 || ^30.0.0',
            '@jest/globals': '^30.0.0',
            yaml: '^2.0.0',
          },
          peerDependenciesMeta: { yaml: { optional: true } },
        },
      ],
      ['jest', '28.1.0'],
    ]);
    const message = (await checks(root)).byName.get('packages')?.message ?? '';
    expect(message).toContain('jest@^29.0.0 || ^30.0.0');
    expect(message).toContain('28.1.0');
    expect(message).toContain('@jest/globals');
    expect(message).not.toContain('yaml');
  });

  it('fails when no evalmany package is installed', async () => {
    const root = scratch({ 'package.json': '{}' });
    expect((await checks(root)).byName.get('packages')).toMatchObject({ status: 'fail' });
  });

  it('finds packages in a parent folder up to the project root', async () => {
    const root = scratch({ '.git/HEAD': 'ref: refs/heads/main\n', 'app/package.json': '{}' });
    install(root, [core]);
    expect((await checks(join(root, 'app'))).byName.get('packages')).toMatchObject({
      status: 'ok',
    });
  });
});

describe('evalmany doctor packages: prereleases and where peers are found', () => {
  const adapter: [string, string, Record<string, unknown>] = [
    '@evalmany/vitest',
    '0.1.0',
    { peerDependencies: { vitest: '^4.1.12 || ^5.0.3' } },
  ];

  it('warns, and never passes, a peer that is a prerelease', async () => {
    const root = scratch({ 'package.json': '{}' });
    install(root, [['@evalmany/core', '0.1.0'], adapter, ['vitest', '5.0.3-rc.1']]);
    const found = (await checks(root)).byName.get('packages');
    expect(found).toMatchObject({ status: 'warn' });
    expect(found?.message).toContain('vitest 5.0.3-rc.1 is a prerelease; range not checked');
    expect(found?.fix).toBeTruthy();
  });

  it.each([
    ['0.1.0-alpha.1', '^0.1.0-alpha.1', 'ok'],
    ['0.1.0', '^0.1.0-alpha.1', 'ok'],
    ['0.1.0-alpha.10', '^0.1.0-alpha.9', 'ok'],
    ['0.1.0-alpha.1', '^0.1.0-alpha.2', 'fail'],
    ['0.1.0-alpha.1', '^0.1.0', 'fail'],
    ['0.2.0-alpha.1', '^0.1.0-alpha.1', 'fail'],
  ])('judges a peer of this repository at %s against %s', async (version, range, status) => {
    const root = scratch({ 'package.json': '{}' });
    install(root, [
      ['@evalmany/core', version],
      ['@evalmany/vitest', version, { peerDependencies: { '@evalmany/core': range } }],
    ]);
    expect((await checks(root)).byName.get('packages')).toMatchObject({ status });
  });

  it('still fails a real problem beside a prerelease', async () => {
    const root = scratch({ 'package.json': '{}' });
    install(root, [
      ['@evalmany/core', '0.1.0'],
      ['@evalmany/node-test', '0.2.0'],
      adapter,
      ['vitest', '5.0.3-rc.1'],
    ]);
    expect((await checks(root)).byName.get('packages')).toMatchObject({ status: 'fail' });
  });

  it('reads a peer from the folder of the package that declares it, as a pnpm layout has it', async () => {
    const root = scratch({ 'package.json': '{}' });
    // The adapter sits in the store; its own vitest is 5.0.5, and the project root holds 3.0.0.
    const store = join(root, 'node_modules', '.pnpm', 'adapter', 'node_modules');
    install(store.replace(/node_modules$/, ''), []);
    for (const [name, version, extra] of [
      ['@evalmany/core', '0.1.0'],
      adapter,
      ['vitest', '5.0.5'],
    ] as [string, string, Record<string, unknown>?][]) {
      const file = join(store, name, 'package.json');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ name, version, ...extra }));
    }
    mkdirSync(join(root, 'node_modules', '@evalmany'), { recursive: true });
    for (const name of ['core', 'vitest'])
      symlinkSync(
        join(store, '@evalmany', name),
        join(root, 'node_modules', '@evalmany', name),
        'junction',
      );
    install(root, [['vitest', '3.0.0']]);
    expect((await checks(root)).byName.get('packages')).toMatchObject({ status: 'ok' });
  });
});

describe('evalmany doctor peers outside the package folders', () => {
  it('warns when a peer is found only in a path that ES modules do not search', async () => {
    const root = scratch({ 'package.json': '{}' });
    install(root, [
      ['@evalmany/core', '0.1.0'],
      ['@evalmany/vitest', '0.1.0', { peerDependencies: { vitest: '^4.1.12 || ^5.0.3' } }],
    ]);
    const lib = scratch({
      'vitest/package.json': JSON.stringify({ name: 'vitest', version: '5.0.5' }),
    });
    const Module = createRequire(import.meta.url)('node:module') as { _initPaths(): void };
    const before = process.env['NODE_PATH'];
    process.env['NODE_PATH'] = lib;
    Module._initPaths();
    try {
      const found = (await checks(root)).byName.get('packages');
      expect(found).toMatchObject({ status: 'warn' });
      expect(found?.message).toContain('vitest');
      expect(found?.message).toContain('ES modules');
    } finally {
      if (before === undefined) delete process.env['NODE_PATH'];
      else process.env['NODE_PATH'] = before;
      Module._initPaths();
    }
  });
});

describe('evalmany doctor runner', () => {
  it('fails when the detected runner has no adapter, and passes with one', async () => {
    const root = scratch({
      'package.json': JSON.stringify({ devDependencies: { vitest: '^5.0.5' } }),
    });
    const missing = (await checks(root)).byName.get('adapter');
    expect(missing).toMatchObject({ status: 'fail' });
    expect(missing?.message).toContain('@evalmany/vitest');
    install(root, [['@evalmany/vitest', '0.1.0']]);
    expect((await checks(root)).byName.get('adapter')).toMatchObject({ status: 'ok' });
  });

  it('warns when no runner is detected', async () => {
    const root = scratch({ 'package.json': '{}' });
    expect((await checks(root)).byName.get('adapter')).toMatchObject({ status: 'warn' });
  });
});

describe('evalmany doctor node:test report', () => {
  it('recognizes the declared node:test adapter before init writes the eval script', async () => {
    const root = scratch({
      'package.json': JSON.stringify({ devDependencies: { '@evalmany/node-test': '^0.1.0' } }),
    });
    install(root, [['@evalmany/node-test', '0.1.0']]);
    expect((await checks(root)).byName.get('adapter')).toMatchObject({ status: 'ok' });
  });

  const project = (script?: string) =>
    JSON.stringify({ scripts: { test: 'node --test', ...(script && { eval: script }) } });
  const status = async (script?: string) => {
    const root = scratch({ 'package.json': project(script) });
    return (await checks(root)).byName.get('node-test-report')?.status;
  };
  it('warns for every script that init did not write, and names the flags', async () => {
    const variants = [
      `node --test ${NODE_TEST_TAP_FLAGS} evals`,
      `node --test evals ${NODE_TEST_TAP_FLAGS}`,
      `node --test --test-reporter=tap --test-reporter-destination=eval-results/node-test.tap.bak evals`,
      `echo --test-reporter=tap && node --test evals`,
      'npm run test:node',
    ];
    for (const script of variants) {
      const found = (await checks(scratch({ 'package.json': project(script) }))).byName.get(
        'node-test-report',
      );
      expect(found, script).toMatchObject({ status: 'warn' });
      expect(found?.message).toContain('differs from the one init writes');
      expect(found?.fix).toContain(NODE_TEST_TAP_FLAGS);
    }
    expect(await status()).toBe('warn');
  });

  it('passes on the script that init writes', async () => {
    const root = scratch({ 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }) });
    await init(root, ['--runner', 'node-test']);
    expect((await checks(root)).byName.get('node-test-report')).toMatchObject({ status: 'ok' });
  });

  it('accepts the script that init writes for each syntax', async () => {
    for (const syntax of ['ts', 'cjs']) {
      const script = scripts('node-test', syntax as Syntax, undefined)['eval'] as string;
      expect(await status(script), syntax).toBe('ok');
    }
  });

  it('is not listed for other runners', async () => {
    const other = scratch({
      'package.json': JSON.stringify({ devDependencies: { vitest: '^5.0.5' } }),
    });
    expect((await checks(other)).byName.has('node-test-report')).toBe(false);
  });
});

describe('evalmany doctor workflow', () => {
  it('has no workflow check without a workflow, and passes on what init wrote', async () => {
    const root = scratch({ 'package.json': '{}' });
    expect((await checks(root)).byName.has('workflow')).toBe(false);
    await init(root);
    expect((await checks(root)).byName.get('workflow')).toMatchObject({ status: 'ok' });
  });

  it('warns when init would write another workflow now, and names the command', async () => {
    const root = scratch({ 'package.json': '{}' });
    await init(root);
    const other = '89abcdef0123456789abcdef0123456789abcdef';
    const found = (await checks(root, [], { actionCommit: other })).byName.get('workflow');
    expect(found).toMatchObject({ status: 'warn' });
    expect(found?.fix).toContain('evalmany init --dry-run');
  });

  it('warns that it cannot compare when init cannot choose a runner', async () => {
    const root = scratch({ 'package.json': '{}' });
    await init(root);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { vitest: '^5.0.5', jest: '^30.0.0' } }),
    );
    const found = (await checks(root)).byName.get('workflow');
    expect(found).toMatchObject({ status: 'warn' });
    expect(found?.message).toContain('choose --runner');
  });

  it('does not check a workflow that init did not write for this project', async () => {
    const root = scratch({ 'package.json': '{}' });
    await init(root);
    const path = join(root, '.github', 'workflows', 'evalmany.yml');
    const text = readFileSync(path, 'utf8');
    writeFileSync(path, text.replace(/^# Project: .*$/m, '# Project: "other"'));
    expect((await checks(root)).byName.has('workflow')).toBe(false);
    writeFileSync(path, 'name: my own ci\non: push\n');
    expect((await checks(root)).byName.has('workflow')).toBe(false);
  });

  it('warns about a workflow that was edited by hand', async () => {
    const root = scratch({ 'package.json': '{}' });
    await init(root);
    const path = join(root, '.github', 'workflows', 'evalmany.yml');
    writeFileSync(path, `${readFileSync(path, 'utf8')}# local note\n`);
    const found = (await checks(root)).byName.get('workflow');
    expect(found).toMatchObject({ status: 'warn' });
    expect(found?.fix).toMatch(/evalmany init --dry-run.*evalmany init --force/);
  });
});

describe('evalmany doctor runtime', () => {
  it('fails below the floor of the package metadata and passes at it', () => {
    expect(checkRuntime('20.11.0')).toMatchObject({ name: 'runtime', status: 'fail' });
    expect(checkRuntime('22.23.4')).toMatchObject({ status: 'ok' });
    expect(checkRuntime(process.versions.node)).toMatchObject({ status: 'ok' });
  });

  it('warns, and never throws, for a prerelease Node.js', async () => {
    expect(checkRuntime('22.0.0-rc.1')).toMatchObject({ name: 'runtime', status: 'warn' });
    expect(checkRuntime('22.0.0-rc.1').message).toContain('prerelease');
  });

  it('reads comparators, carets, tildes and alternatives', () => {
    const table: [string, string, boolean][] = [
      ['0.1.0', '^0.1.0', true],
      ['0.1.9', '^0.1.0', true],
      ['0.2.0', '^0.1.0', false],
      ['0.0.4', '^0.0.3', false],
      ['4.1.12', '^4.1.12 || ^5.0.3', true],
      ['4.1.11', '^4.1.12 || ^5.0.3', false],
      ['5.0.5', '^4.1.12 || ^5.0.3', true],
      ['6.0.0', '^4.1.12 || ^5.0.3', false],
      ['0.91.1', '>=0.91.1 <1.0.0 || ^1.0.0', true],
      ['1.2.0', '>=0.91.1 <1.0.0 || ^1.0.0', true],
      ['0.90.0', '>=0.91.1 <1.0.0 || ^1.0.0', false],
      ['1.2.5', '~1.2.3', true],
      ['1.3.0', '~1.2.3', false],
      ['2.0.0', '2.0.0', true],
      ['9.9.9', 'workspace:^', true],
    ];
    for (const [version, range, expected] of table)
      expect(satisfies(version, range), `${version} in ${range}`).toBe(expected);
  });
});

describe('evalmany doctor cassettes', () => {
  const cassette = JSON.stringify({ version: 1, entries: [] });

  it('reads a symlinked cassette file, so a bad one fails', async ({ skip }) => {
    const root = scratch({ 'target/bad.json': '{}', 'cassettes/placeholder.txt': 'x' });
    symlinkForTest(
      join(root, 'target', 'bad.json'),
      join(root, 'cassettes', 'link.json'),
      'file',
      skip,
    );
    process.chdir(root);
    const found = (await checks(root, ['--cassettes', 'cassettes'])).byName.get('cassettes');
    expect(found).toMatchObject({ status: 'fail' });
    expect(found?.message).toContain('link.json');
  });

  it('fails and names a folder that it cannot read, at any depth', async () => {
    const root = scratch({ 'cassettes/a.json': cassette, 'cassettes/locked/b.json': cassette });
    process.chdir(root);
    const found = (await checks(root, ['--cassettes', 'cassettes'])).byName.get('cassettes');
    expect(found).toMatchObject({ status: 'fail' });
    expect(found?.message).toContain('locked');
  });
});

describe('evalmany doctor cassettes that are not regular files', () => {
  const cassette = JSON.stringify({ version: 1, entries: [] });

  it('lists a link to a folder as skipped, and never reads it', async () => {
    const root = scratch({ 'cassettes/a.json': cassette, 'target/b.json': '{}' });
    symlinkSync(join(root, 'target'), join(root, 'cassettes', 'dir.json'), 'junction');
    process.chdir(root);
    const found = (await checks(root, ['--cassettes', 'cassettes'])).byName.get('cassettes');
    expect(found).toMatchObject({ status: 'warn' });
    expect(found?.message).toContain('skipped');
    expect(found?.message).toContain('dir.json');
  });

  it('lists a device, pipe or socket as skipped without opening it', async () => {
    const root = scratch({ 'cassettes/a.json': cassette, 'cassettes/pipe.json': cassette });
    process.chdir(root);
    const found = (await checks(root, ['--cassettes', 'cassettes'])).byName.get('cassettes');
    expect(found).toMatchObject({ status: 'warn' });
    expect(found?.message).toContain('pipe.json');
  });
});

describe('evalmany doctor on a package.json that is not valid JSON', () => {
  it('names the file, and accepts a byte order mark', async () => {
    const root = scratch({ 'package.json': '{"name":' });
    const bad = await doctor(root);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain(`evalmany: ${join(root, 'package.json')}: not valid JSON (`);
    writeFileSync(join(root, 'package.json'), '\uFEFF{}');
    expect((await doctor(root)).stderr).toBe('');
  });

  it('names the manifest of an installed package', async () => {
    const root = scratch({ 'package.json': '{}', 'node_modules/@evalmany/core/package.json': '' });
    const bad = await doctor(root);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain(
      `${join(root, 'node_modules', '@evalmany', 'core', 'package.json')}: not valid JSON (`,
    );
  });
});

describe('evalmany doctor gitignore without Git', () => {
  it('warns that it cannot tell when Git is not installed', async () => {
    const root = scratch({ '.gitignore': 'eval-results/\n' });
    const path = process.env['PATH'];
    process.env['PATH'] = '';
    try {
      const found = (await checks(root)).byName.get('gitignore');
      expect(found).toMatchObject({ status: 'warn' });
      expect(found?.message).toContain('Git');
    } finally {
      process.env['PATH'] = path;
    }
  });
});

describe('evalmany doctor prerelease versions', () => {
  it('are not judged against a range', () => {
    expect(isPrerelease('5.0.3-rc.1')).toBe(true);
    expect(isPrerelease('5.0.3')).toBe(false);
    expect(() => satisfies('5.0.3-rc.1', '^5.0.3')).toThrow('unsupported version');
  });
});

describe('evalmany doctor output', () => {
  it('prints a line per check with its fix, and exits 1 on a failure', async () => {
    const root = scratch({ 'package.json': '{}' });
    let stdout = '';
    const code = await main(['doctor', '--dir', root], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: () => undefined,
    });
    expect(code).toBe(1);
    expect(stdout).toMatch(/^fail {2}packages {2,}.+\n {10,}fix: .+$/m);
    expect(stdout).toMatch(/^ok {4}runtime /m);
  });

  it('exits 0 when nothing fails, even with warnings', async () => {
    const root = scratch({ 'package.json': '{}' });
    install(root, [['@evalmany/core', '0.1.0']]);
    const { code, report } = await checks(root);
    expect(code).toBe(0);
    expect(report.status).toBe('warn');
  });

  it('rejects bad arguments with exit 2', async () => {
    const root = scratch({ 'package.json': '{}' });
    for (const args of [
      ['--format', 'yaml'],
      ['extra'],
      ['--cassettes', join(root, 'missing')],
      ['--dir', join(root, 'missing')],
    ]) {
      const result = await doctor(root, args);
      expect(result.code, args.join(' ')).toBe(2);
    }
    const help = await main(['doctor', '--help'], {
      stdout: () => undefined,
      stderr: () => undefined,
    });
    expect(help).toBe(0);
  });
});
