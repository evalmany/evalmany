import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bunInstallOutsideRepo, inCi, runInOtherRuntimes } from '../smoke-runtimes.mjs';

// The real smoke script, so a fake spawn records the arguments of a real run.
const FILE = join(dirname(dirname(fileURLToPath(import.meta.url))), 'smoke.mjs');
const CI = { CI: 'true' };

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

/** What `runInOtherRuntimes` returns: the result, the lines it logged and each spawn's call. */
function run(env, results) {
  const { spawn, calls, options } = fakeSpawn(results);
  const lines = [];
  const ok = runInOtherRuntimes(FILE, { env, spawn, log: (line) => lines.push(line) });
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
    log: () => {},
    ...options,
  });
}

describe('runInOtherRuntimes', () => {
  it('gives Deno a fresh DENO_DIR in the temp folder and removes it after the run', () => {
    const { calls, options } = run({});
    const denoDir = options[1]?.env?.DENO_DIR;
    const again = run({}).options[1]?.env?.DENO_DIR;

    expect(calls[1]?.[0]).toBe('deno');
    expect(denoDir).toContain(`${sep}trialkit-deno-`);
    expect(denoDir.startsWith(realpathSync.native(tmpdir()) + sep)).toBe(true);
    expect(again).not.toBe(denoDir);
    expect(existsSync(denoDir)).toBe(false);
  });

  it('names a Deno cache folder that cannot be removed, and keeps the first error', () => {
    const busy = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const { removed, remove } = recordingRemove((dir) => {
      if (dir.includes(`${sep}trialkit-deno-`)) throw busy;
    });
    let thrown;
    try {
      runWith({ remove });
    } catch (error) {
      thrown = error;
    }
    const deno = removed.find((dir) => dir.includes(`${sep}trialkit-deno-`));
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
    const bun = removed.find((dir) => dir.includes(`${sep}trialkit-bun-`));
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
    const bun = removed.find((dir) => dir.includes(`${sep}trialkit-bun-`));
    expect(existsSync(bun)).toBe(false);
  });

  it('runs the file in Bun and in Deno, and passes when both pass', () => {
    const { ok, lines, calls } = run({});

    expect(calls[0]?.[0]).toBe('bun');
    expect(calls[0]?.[1]).not.toBe(FILE);
    expect(calls[0]?.[1]).toContain(`${sep}trialkit-bun-`);
    expect(existsSync(calls[0][1])).toBe(false);
    expect(calls[1]).toEqual(['deno', 'run', '-A', FILE]);
    expect(ok).toBe(true);
    expect(lines).toEqual([]);
  });

  it('loads the build from a scratch install and writes nothing into dist', () => {
    const repo = dirname(dirname(FILE));
    const installed = bunInstallOutsideRepo(repo, FILE);
    const probe = join(installed.dir, 'probe.mjs');
    writeFileSync(
      probe,
      [
        "import { realpathSync } from 'node:fs';",
        'const canon = (path) => realpathSync.native(path);',
        'const root = canon(process.cwd());',
        'const prefix = root + (root.includes("\\\\") ? "\\\\" : "/");',
        "const parent = Bun.fileURLToPath(import.meta.resolve('@trialkit/cases/toml'));",
        "for (const spec of ['@trialkit/core', 'yaml', 'smol-toml']) {",
        '  const resolved = canon(Bun.resolveSync(spec, parent));',
        '  const inside = resolved.toLowerCase().startsWith(prefix.toLowerCase());',
        '  console.log(inside ? "INSIDE" : "OUTSIDE", spec, resolved);',
        '  if (!inside) process.exitCode = 1;',
        '}',
      ].join('\n'),
    );
    try {
      for (const name of readdirSync(join(repo, 'packages'))) {
        expect(existsSync(join(repo, 'packages', name, 'dist', 'tsconfig.json'))).toBe(false);
      }
      const bunBin = process.env.BUN_BIN || 'bun';
      const bun = spawnSync(bunBin, [probe], { cwd: installed.dir, encoding: 'utf8' });
      if (bun.error?.code === 'ENOENT') {
        if (inCi()) throw new Error('bun is not installed');
        return;
      }
      const bunOutput = `stdout:\n${bun.stdout ?? ''}\nstderr:\n${bun.stderr ?? ''}`;
      expect(bun.status, bunOutput).toBe(0);
      expect(bun.stderr ?? '').not.toContain('directory mismatch');
      expect(bun.stdout).not.toContain('OUTSIDE');
      for (const spec of ['@trialkit/core', 'yaml', 'smol-toml']) {
        const line = bun.stdout.split('\n').find((item) => item.startsWith(`INSIDE ${spec} `));
        expect(line).toContain(`${sep}trialkit-bun-`);
      }
      expect(bun.stdout).toContain(`${sep}dist${sep}`);
      expect(bun.stdout).not.toContain(`${sep}src${sep}`);
    } finally {
      rmSync(installed.dir, { recursive: true, force: true });
    }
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

describe('inCi', () => {
  it.each([
    [{ CI: 'true' }, true],
    [{ CI: '1' }, true],
    [{}, false],
    [{ CI: '' }, false],
    [{ CI: '0' }, false],
    [{ CI: 'false' }, false],
  ])('for %j is %s', (env, expected) => {
    expect(inCi(env)).toBe(expected);
  });
});
