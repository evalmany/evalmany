import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bunInstallOutsideRepo, runInOtherRuntimes } from '../smoke-runtimes.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

// The real smoke script, so a fake spawn records the arguments of a real run.
const FILE = join(dirname(dirname(fileURLToPath(import.meta.url))), 'smoke.mjs');
const CI = { CI: 'true' };
const scratch = scratchFolders();

const notInstalled = { error: Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' }) };
const timedOut = { error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) };

/**
 * A `spawn` that records each call and its options, and answers with `results[command]`
 * (exit code 0 if none).
 */
function fakeSpawn(results = {}) {
  const calls = [];
  const options = [];
  const spawn = (command, args, opts) => {
    calls.push([command, ...args]);
    options.push(opts);
    return results[command] ?? { status: 0 };
  };
  return { spawn, calls, options };
}

/** The launcher tests need a scratch path, not a copy of every built package. */
function fakeInstall(_root, file) {
  const dir = mkdtempSync(join(tmpdir(), 'evalmany-bun-'));
  return { dir, script: join(dir, file.split(/[\\/]/).at(-1)) };
}

/** What `runInOtherRuntimes` returns: the result, the lines it logged and each spawn's call. */
function run(env, results) {
  const { spawn, calls, options } = fakeSpawn(results);
  const lines = [];
  const ok = runInOtherRuntimes(FILE, {
    env,
    spawn,
    install: fakeInstall,
    log: (line) => lines.push(line),
  });
  return { ok, lines, calls, options };
}

/** Records each `remove` call and runs `fail` first, so that a test can make a removal fail. */
function recordingRemove(fail = () => {}) {
  const removed = [];
  const remove = (dir) => {
    removed.push(dir);
    fail(dir);
    rmSync(dir, { recursive: true, force: true });
  };
  return { removed, remove };
}

/** `runInOtherRuntimes` with a fake spawn that passes, and the given options. */
function runWith(options) {
  return runInOtherRuntimes(FILE, {
    env: {},
    spawn: fakeSpawn().spawn,
    install: fakeInstall,
    log: () => {},
    ...options,
  });
}

describe('runInOtherRuntimes', () => {
  it('uses the supplied installer for a launcher test', () => {
    const calls = [];
    const install = (root, file) => {
      calls.push([root, file]);
      return fakeInstall(root, file);
    };
    expect(runWith({ install })).toBe(true);
    expect(calls).toEqual([[join(dirname(FILE), '..'), FILE]]);
  });

  it('gives Deno a fresh DENO_DIR in the temp folder and removes it after the run', () => {
    const { calls, options } = run({});
    const denoDir = options[1]?.env?.DENO_DIR;
    const again = run({}).options[1]?.env?.DENO_DIR;

    expect(calls[1]?.[0]).toBe('deno');
    expect(denoDir).toContain(`${sep}evalmany-deno-`);
    expect(denoDir.startsWith(realpathSync.native(tmpdir()) + sep)).toBe(true);
    expect(again).not.toBe(denoDir);
    expect(existsSync(denoDir)).toBe(false);
  });

  it('names a Deno cache folder that cannot be removed, and keeps the first error', () => {
    const busy = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const { removed, remove } = recordingRemove((dir) => {
      if (dir.includes(`${sep}evalmany-deno-`)) throw busy;
    });
    let thrown;
    try {
      runWith({ remove });
    } catch (error) {
      thrown = error;
    }
    const deno = removed.find((dir) => dir.includes(`${sep}evalmany-deno-`));
    try {
      expect(deno).toBeDefined();
      expect(thrown?.message).toBe(`could not remove the Deno cache folder ${deno}`);
      expect(thrown?.cause).toBe(busy);
    } finally {
      for (const dir of removed) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('names both scratch folders when neither can be removed', () => {
    const busy = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const { removed, remove } = recordingRemove(() => {
      throw busy;
    });
    let thrown;
    try {
      runWith({ remove });
    } catch (error) {
      thrown = error;
    }
    try {
      expect(thrown).toBeInstanceOf(AggregateError);
      expect(thrown.errors.map((error) => error.message)).toEqual([
        `could not remove the Bun folder ${removed[0]}`,
        `could not remove the Deno cache folder ${removed[1]}`,
      ]);
    } finally {
      for (const dir of removed) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('removes the Bun folder when the Deno folder cannot be made', () => {
    const failure = new Error('ENOSPC: no space left on device');
    const { removed, remove } = recordingRemove();
    expect(() =>
      runWith({
        remove,
        mkdtemp: () => {
          throw failure;
        },
      }),
    ).toThrow(failure);
    const bun = removed.find((dir) => dir.includes(`${sep}evalmany-bun-`));
    expect(bun).toBeDefined();
    expect(existsSync(bun)).toBe(false);
  });

  it('removes both folders when the Deno folder cannot be canonicalized', () => {
    const failure = new Error('ENOENT: no such file or directory');
    const made = [];
    const { removed, remove } = recordingRemove();
    const mkdtemp = (prefix) => {
      const dir = mkdtempSync(prefix);
      made.push(dir);
      return dir;
    };
    expect(() =>
      runWith({
        remove,
        mkdtemp,
        realpath: () => {
          throw failure;
        },
      }),
    ).toThrow(failure);
    expect(made).toHaveLength(1);
    expect(removed).toContain(made[0]);
    expect(existsSync(made[0])).toBe(false);
    const bun = removed.find((dir) => dir.includes(`${sep}evalmany-bun-`));
    expect(existsSync(bun)).toBe(false);
  });

  it('runs the file in Bun and in Deno, and passes when both pass', () => {
    const { ok, lines, calls } = run({});

    expect(calls[0]?.[0]).toBe('bun');
    expect(calls[0]?.[1]).not.toBe(FILE);
    expect(calls[0]?.[1]).toContain(`${sep}evalmany-bun-`);
    expect(existsSync(calls[0][1])).toBe(false);
    expect(calls[1]).toEqual(['deno', 'run', '-A', FILE]);
    expect(ok).toBe(true);
    expect(lines).toEqual([]);
  });

  it('uses BUN_BIN for the Bun command', () => {
    const { calls } = run({ BUN_BIN: 'bun-from-env' });

    expect(calls[0]?.[0]).toBe('bun-from-env');
    expect(calls[1]?.[0]).toBe('deno');
  });

  it('skips a runtime that is not installed when CI is not set, and says so', () => {
    const { ok, lines, calls } = run({}, { bun: notInstalled, deno: notInstalled });

    expect(ok).toBe(true);
    expect(lines).toEqual(['- bun: not installed, skipped', '- deno: not installed, skipped']);
    expect(calls).toHaveLength(2);
  });

  it.each([['bun'], ['deno']])('fails in CI when %s is not installed', (missing) => {
    const { ok, lines, calls } = run(CI, { [missing]: notInstalled });

    expect(ok).toBe(false);
    expect(lines).toEqual([`\u2717 ${missing}: not installed, and the check in CI must run in it`]);
    // The other runtime still runs, so that one log shows every problem.
    expect(calls).toHaveLength(2);
  });

  it('fails for a runtime in which the file fails', () => {
    expect(run({}, { bun: { status: 1 } }).ok).toBe(false);
    expect(run({}, { deno: { status: 1 } }).ok).toBe(false);
    expect(run({}, { deno: { status: null, error: new Error('spawn failed') } }).ok).toBe(false);
  });

  it('fails for a runtime that does not finish, and names the limit', () => {
    const { ok, lines } = run({}, { bun: timedOut });

    expect(ok).toBe(false);
    expect(lines).toEqual(['\u2717 bun: did not finish in 30 s']);
  });
});

it('copies root SDK fixtures, subpath peers, their dependencies and installed peers into Bun scratch', () => {
  const root = scratch('evalmany-smoke-peers-');
  const manifest = JSON.stringify({
    name: '@evalmany/neutral',
    main: './dist/index.js',
    peerDependencies: { 'fixture-peer': '^1.0.0' },
  });
  const entry = `
    import './smoke-runtimes.mjs';
    import '@evalmany/neutral';
    import sdk from 'fixture-sdk/test.js';
    console.log(sdk);
  `;
  const neutral = "require('fixture-peer/subpath');";
  writeFiles(root, {
    'package.json': JSON.stringify({ devDependencies: { 'fixture-sdk': '1.0.0' } }),
    'scripts/smoke.mjs': entry,
    'scripts/smoke-runtimes.mjs': readFileSync(join(dirname(FILE), 'smoke-runtimes.mjs'), 'utf8'),
    'scripts/child-process.mjs': readFileSync(join(dirname(FILE), 'child-process.mjs'), 'utf8'),
    'packages/neutral/package.json': manifest,
    'packages/neutral/dist/index.js': neutral,
    'node_modules/@evalmany/neutral/package.json': manifest,
    'node_modules/@evalmany/neutral/dist/index.js': neutral,
    'node_modules/fixture-peer/package.json': JSON.stringify({
      name: 'fixture-peer',
      main: './index.js',
    }),
    'node_modules/fixture-peer/index.js': '',
    'node_modules/fixture-peer/subpath.js': 'module.exports = 1;',
    'node_modules/fixture-sdk/package.json': JSON.stringify({
      name: 'fixture-sdk',
      main: './index.js',
      dependencies: { 'fixture-transport': '1.0.0' },
      // Like `ai` and `zod`: an installed peer must be copied, a missing optional one skipped.
      peerDependencies: { 'fixture-schema': '^1.0.0', 'fixture-absent': '^1.0.0' },
      peerDependenciesMeta: { 'fixture-absent': { optional: true } },
    }),
    'node_modules/fixture-sdk/index.js': "require('fixture-transport');",
    'node_modules/fixture-schema/package.json': JSON.stringify({
      name: 'fixture-schema',
      main: './index.js',
    }),
    'node_modules/fixture-schema/index.js': 'module.exports = 4;',
    'node_modules/fixture-sdk/test.js': 'module.exports = 2;',
    'node_modules/fixture-transport/package.json': JSON.stringify({
      name: 'fixture-transport',
      main: './index.js',
    }),
    'node_modules/fixture-transport/index.js': 'module.exports = 3;',
  });
  const installed = bunInstallOutsideRepo(root, join(root, 'scripts/smoke.mjs'));
  try {
    for (const name of ['fixture-sdk', 'fixture-peer', 'fixture-transport', 'fixture-schema']) {
      const copied = join(installed.dir, 'node_modules', name);
      expect(lstatSync(copied).isSymbolicLink(), name).toBe(false);
      expect(readFileSync(join(copied, 'package.json'), 'utf8')).toContain(`"${name}"`);
    }
    expect(existsSync(join(installed.dir, 'node_modules', 'fixture-absent'))).toBe(false);
    expect(
      execFileSync(process.execPath, [installed.script], {
        cwd: installed.dir,
        encoding: 'utf8',
        timeout: 30_000,
      }).trim(),
    ).toBe('2');
  } finally {
    rmSync(installed.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
