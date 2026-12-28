// The install steps of the generated workflow (spec/init.md): the head installs from the lockfile
// only when the package manager reads one for the project, and the base never does. The Python CLI
// applies the same rule to uv (python/cli/tests/test_init.py), and reads the glob rows of
// spec/fixtures/init/workspace-globs.json. Only this CLI reads pnpm-workspace.json.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { main } from '../src/cli.js';
import { globSelects, pnpmPackages } from '../src/commands/init/lockfile.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../../spec/fixtures/init/${name}`, import.meta.url), 'utf8'));
const globRows: { why: string; pattern: string; path: string; selects: boolean }[] =
  fixture('workspace-globs.json');
const pnpmRows: { why: string; text: string; packages: string[] }[] =
  fixture('pnpm-workspace.json');

type Manager = 'pnpm' | 'yarn' | 'bun';
const MANAGERS: Record<Manager, { lock: string; frozen: string; plain: string }> = {
  pnpm: { lock: 'pnpm-lock.yaml', frozen: 'pnpm install --frozen-lockfile', plain: 'pnpm install' },
  yarn: { lock: 'yarn.lock', frozen: 'yarn install --frozen-lockfile', plain: 'yarn install' },
  bun: { lock: 'bun.lock', frozen: 'bun install --frozen-lockfile', plain: 'bun install' },
};

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
function scratch(): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-init-lockfile-')));
  folders.push(folder);
  mkdirSync(join(folder, '.git'));
  return folder;
}
function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
/** Defines a workspace in the root folder, in the form that the package manager reads. */
function defineWorkspace(root: string, pm: Manager, patterns: string[]): void {
  if (pm === 'pnpm')
    put(
      root,
      'pnpm-workspace.yaml',
      `packages:\n${patterns.map((p) => `  - '${p}'`).join('\n')}\n`,
    );
  else put(root, 'package.json', JSON.stringify({ private: true, workspaces: patterns }));
}
/** The command that the head install step runs in a project folder with the files that it has now. */
function decided(script: string, project: string): string {
  const [, tests = '', frozen = '', plain = ''] =
    /^if (.+); then (.+); else (.+); fi$/.exec(script) ?? [];
  const found = [...tests.matchAll(/\[ -f (\S+) \]/g)].some(([, path = '']) =>
    existsSync(join(project, path)),
  );
  return found ? frozen : plain;
}
/** Initializes the project, and returns the command of the head install and that of the base. */
async function install(root: string, pm: string, dir: string, workflow: string) {
  const errors: string[] = [];
  const code = await main(
    ['init', '--dir', join(root, dir), '--yes', '--pm', pm, '--runner', 'node-test'],
    {
      stdout: () => undefined,
      stderr: (message) => {
        errors.push(message);
      },
      actionCommit: SHA,
    },
  );
  expect({ code, errors }).toEqual({ code: 0, errors: [] });
  const steps = parseYaml(readFileSync(join(root, '.github/workflows', workflow), 'utf8')).jobs
    .compare.steps as { name?: string; run?: string }[];
  const run = (name: string) => steps.find((step) => step.name === name)?.run ?? '';
  return {
    head: decided(run('Install the head'), join(root, dir)),
    base: run('Install the base').trim().split('\n').at(-1),
  };
}

describe.each(Object.keys(MANAGERS) as Manager[])('%s installs from a lockfile', (pm) => {
  const { lock, frozen, plain } = MANAGERS[pm];
  const member = (root: string): void => put(root, 'apps/demo/package.json', '{"name":"demo"}');

  it.each([
    ['a star', ['apps/*']],
    ['the folder', ['apps/demo']],
    ['a double star', ['**/demo']],
    ['a question mark', ['apps/d?mo']],
    ['an exclusion of another folder', ['apps/*', '!apps/other']],
  ])('at the head, of the root that lists the project with %s', async (_why, patterns) => {
    const root = scratch();
    put(root, lock, '');
    defineWorkspace(root, pm, patterns ?? []);
    member(root);

    expect(
      await install(
        root,
        pm,
        'apps/demo',
        'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
      ),
    ).toEqual({
      head: frozen,
      base: plain,
    });
  });

  it.each([
    ['no workspace', undefined],
    ['other patterns', ['packages/*']],
    ['an exclusion', ['apps/*', '!apps/demo']],
    ['a folder of another name', ['apps/other']],
  ])('not of the root that lists no project with %s', async (_why, patterns) => {
    const root = scratch();
    put(root, lock, '');
    if (patterns) defineWorkspace(root, pm, patterns);
    member(root);

    expect(
      await install(
        root,
        pm,
        'apps/demo',
        'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
      ),
    ).toEqual({
      head: plain,
      base: plain,
    });
  });

  it('not of a root without a lockfile, whatever its workspace lists', async () => {
    const root = scratch();
    defineWorkspace(root, pm, ['apps/*']);
    member(root);

    expect(
      (
        await install(
          root,
          pm,
          'apps/demo',
          'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
        )
      ).head,
    ).toBe(plain);
  });

  it('for a project whose package.json init creates, as for the next run', async () => {
    const root = scratch();
    put(root, lock, '');
    defineWorkspace(root, pm, ['apps/*']);

    expect(
      (
        await install(
          root,
          pm,
          'apps/demo',
          'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
        )
      ).head,
    ).toBe(frozen);
  });

  it('at the head, of the project folder, below a root that lists nothing', async () => {
    const root = scratch();
    put(root, 'apps/demo/package.json', '{"name":"demo"}');
    put(root, `apps/demo/${lock}`, '');

    expect(
      await install(
        root,
        pm,
        'apps/demo',
        'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
      ),
    ).toEqual({
      head: frozen,
      base: plain,
    });
  });

  it('at the head, of the root, for a project in the root folder', async () => {
    const root = scratch();
    put(root, lock, '');

    expect(await install(root, pm, '.', 'evalmany.yml')).toEqual({ head: frozen, base: plain });
  });

  it('not of a workspace in a file that is not valid', async () => {
    const root = scratch();
    put(root, lock, '');
    member(root);
    put(root, pm === 'pnpm' ? 'pnpm-workspace.yaml' : 'package.json', '{ not a workspace');

    expect(
      (
        await install(
          root,
          pm,
          'apps/demo',
          'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
        )
      ).head,
    ).toBe(plain);
  });
});

describe('the forms of a workspace', () => {
  it.each(['yarn', 'bun'] as const)('lists the packages of the object form for %s', async (pm) => {
    const root = scratch();
    put(root, MANAGERS[pm].lock, '');
    put(root, 'package.json', JSON.stringify({ workspaces: { packages: ['apps/*'] } }));
    put(root, 'apps/demo/package.json', '{"name":"demo"}');

    expect(
      (
        await install(
          root,
          pm,
          'apps/demo',
          'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
        )
      ).head,
    ).toBe(MANAGERS[pm].frozen);
  });

  it('reads the second lockfile name of Bun', async () => {
    const root = scratch();
    put(root, 'bun.lockb', '');
    defineWorkspace(root, 'bun', ['apps/*']);
    put(root, 'apps/demo/package.json', '{"name":"demo"}');

    expect(
      (
        await install(
          root,
          'bun',
          'apps/demo',
          'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
        )
      ).head,
    ).toBe(MANAGERS.bun.frozen);
  });

  it('keeps the workspace of pnpm out of the reading of Yarn and Bun, and the reverse', async () => {
    const root = scratch();
    put(root, 'yarn.lock', '');
    put(root, 'pnpm-workspace.yaml', "packages:\n  - 'apps/*'\n");
    put(root, 'apps/demo/package.json', '{"name":"demo"}');

    expect(
      (
        await install(
          root,
          'yarn',
          'apps/demo',
          'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
        )
      ).head,
    ).toBe(MANAGERS.yarn.plain);

    const other = scratch();
    put(other, 'pnpm-lock.yaml', '');
    put(other, 'package.json', JSON.stringify({ workspaces: ['apps/*'] }));
    put(other, 'apps/demo/package.json', '{"name":"demo"}');

    expect(
      (
        await install(
          other,
          'pnpm',
          'apps/demo',
          'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
        )
      ).head,
    ).toBe(MANAGERS.pnpm.plain);
  });

  it('uses the lockfile of npm in the project folder only', async () => {
    const root = scratch();
    put(root, 'package-lock.json', '{}');
    put(root, 'package.json', JSON.stringify({ workspaces: ['apps/*'] }));
    put(root, 'apps/demo/package.json', '{"name":"demo"}');

    expect(
      await install(
        root,
        'npm',
        'apps/demo',
        'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
      ),
    ).toEqual({
      head: 'npm install',
      base: 'npm install',
    });

    const own = scratch();
    put(own, 'apps/demo/package.json', '{"name":"demo"}');
    put(own, 'apps/demo/package-lock.json', '{}');

    expect(
      await install(
        own,
        'npm',
        'apps/demo',
        'evalmany-demo-98ab58245c533038976c3242180390db524466873d10636aaa87b64812fee5fd.yml',
      ),
    ).toEqual({
      head: 'npm ci',
      base: 'npm install',
    });
  });
});

describe('the base install', () => {
  it.each(['npm', 'pnpm', 'yarn', 'bun'] as const)(
    'never has the flag for %s, with a lockfile for the head or without one',
    async (pm) => {
      const locked = scratch();
      put(locked, 'package.json', '{"name":"demo"}');
      for (const name of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock'])
        put(locked, name, '');
      const bare = scratch();
      put(bare, 'package.json', '{"name":"demo"}');

      const withLock = await install(locked, pm, '.', 'evalmany.yml');
      const without = await install(bare, pm, '.', 'evalmany.yml');

      expect(withLock.head).toMatch(/--frozen-lockfile$|^npm ci$/);
      expect(without.head).not.toMatch(/--frozen-lockfile|npm ci/);
      expect(withLock.base).toBe(`${pm} install`);
      expect(without.base).toBe(`${pm} install`);
    },
  );
});

describe('the patterns of pnpm-workspace.yaml', () => {
  it.each(pnpmRows)('reads $why', ({ text, packages }) => {
    expect(pnpmPackages(text)).toEqual(packages);
  });
});

describe('the glob patterns of workspaces', () => {
  it.each(globRows)('$why: $pattern and $path', ({ pattern, path, selects }) => {
    expect(globSelects(pattern, path)).toBe(selects);
  });
});
