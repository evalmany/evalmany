import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { inCi, runInOtherRuntimes } from '../smoke-runtimes.mjs';

// The real folder, so that the tsconfig file that Bun gets exists.
const FILE = join(dirname(dirname(fileURLToPath(import.meta.url))), 'smoke.mjs');
const CI = { CI: 'true' };

const notInstalled = { error: Object.assign(new Error('spawnSync ENOENT'), { code: 'ENOENT' }) };
const timedOut = { error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) };

/** A `spawn` that records each call and answers with `results[command]` (exit code 0 if none). */
function fakeSpawn(results = {}) {
  const calls = [];
  const spawn = (command, args) => {
    calls.push([command, ...args]);
    return results[command] ?? { status: 0 };
  };
  return { spawn, calls };
}

/** What `runInOtherRuntimes` returns, with the lines it logged. */
function run(env, results) {
  const { spawn, calls } = fakeSpawn(results);
  const lines = [];
  const ok = runInOtherRuntimes(FILE, { env, spawn, log: (line) => lines.push(line) });
  return { ok, lines, calls };
}

describe('runInOtherRuntimes', () => {
  it('runs the file in Bun and in Deno, and passes when both pass', () => {
    const { ok, lines, calls } = run({});

    expect(calls).toEqual([
      ['bun', '--tsconfig-override', join(dirname(FILE), 'smoke-tsconfig.json'), FILE],
      ['deno', 'run', '-A', FILE],
    ]);
    expect(ok).toBe(true);
    expect(lines).toEqual([]);
  });

  it('gives Bun a tsconfig without `paths`, so that it loads the build of every package', () => {
    const [, , override] = run({}).calls[0] ?? [];
    const config = JSON.parse(readFileSync(override ?? '', 'utf8'));

    expect(config.compilerOptions?.paths).toBeUndefined();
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
    expect(lines).toEqual([`✗ ${missing}: not installed, and the check in CI must run in it`]);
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
    expect(lines).toEqual(['✗ bun: did not finish in 30 s']);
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
