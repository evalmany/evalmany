import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lintWorkflows } from '../actionlint.mjs';
import { inCi } from '../smoke-runtimes.mjs';
import { scratchFolders } from './helpers.mjs';

// `lintWorkflows` with a fake `spawn` shows the rule: a missing actionlint fails in CI and skips on a
// developer's machine. The last two tests run the real actionlint, when it is there.

const root = join(import.meta.dirname, '..', '..');
const scratch = scratchFolders();

const notInstalled = {
  error: Object.assign(new Error('spawnSync actionlint ENOENT'), { code: 'ENOENT' }),
};

/** A `spawn` that records each call, and answers `-version` and the lint with `version` and `lint`. */
function fakeSpawn({ version = { status: 0, stdout: '1.7.12\n' }, lint = { status: 0 } } = {}) {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return args[0] === '-version' ? version : lint;
  };
  return { spawn, calls };
}

/** What `lintWorkflows` returns for fake answers, with the lines that it logged. */
function lintWith(env, results) {
  const { spawn, calls } = fakeSpawn(results);
  const lines = [];
  const ok = lintWorkflows(['a.yml', 'b.yml'], { env, spawn, log: (line) => lines.push(line) });
  return { ok, lines, calls };
}

describe('lintWorkflows', () => {
  it('lints the files from the root of the repository, wherever the call starts', () => {
    const start = process.cwd();
    process.chdir(scratch('trialkit-actionlint-cwd-'));
    let result;
    try {
      result = lintWith({});
    } finally {
      process.chdir(start);
    }
    const { ok, lines, calls } = result;

    expect(calls.map(({ options }) => options.cwd)).toEqual([root, root]);
    // Two 120 s hang guards. The Vitest limit allows both plus 60 s.
    expect(calls.map(({ options }) => options.timeout)).toEqual([120_000, 120_000]);
    expect(ok).toBe(true);
    expect(lines).toEqual([]);
  });

  it('lints the files with shellcheck and pyflakes off, after it asks for the version', () => {
    const { calls } = lintWith({});

    expect(calls.map(({ command, args }) => [command, ...args])).toEqual([
      ['actionlint', '-version'],
      ['actionlint', '-no-color', '-shellcheck=', '-pyflakes=', 'a.yml', 'b.yml'],
    ]);
  });

  it('fails, and shows what actionlint found, when it finds a problem', () => {
    const findings = 'a.yml:3:5: property "nope" is not defined [expression]\n';
    const { ok, lines } = lintWith({}, { lint: { status: 1, stdout: findings, stderr: '' } });

    expect(ok).toBe(false);
    expect(lines).toEqual([`\u2717 actionlint: ${findings.trimEnd()}`]);
  });

  it('skips when actionlint is not installed and CI is not set, and says so', () => {
    const { ok, lines, calls } = lintWith({}, { version: notInstalled });

    expect(ok).toBe(true);
    expect(lines).toEqual(['- actionlint: not installed, skipped']);
    expect(calls).toHaveLength(1);
  });

  it.each([{ CI: 'true' }, { CI: '1' }])(
    'fails in CI (%j) when actionlint is not installed',
    (env) => {
      const { ok, lines, calls } = lintWith(env, { version: notInstalled });

      expect(ok).toBe(false);
      expect(lines).toEqual(['\u2717 actionlint: not installed, and the check in CI must run it']);
      expect(calls).toHaveLength(1);
    },
  );

  it.each([{ CI: '' }, { CI: '0' }, { CI: 'false' }])('skips for %j: that is not CI', (env) => {
    expect(lintWith(env, { version: notInstalled }).ok).toBe(true);
  });

  it.each([
    ['exits with an error code', { status: 2, stdout: '', stderr: 'bad flag\n' }, 'bad flag'],
    ['cannot start', { error: new Error('spawn EACCES'), status: null }, 'spawn EACCES'],
    ['exits with an error code and says nothing', { status: 3 }, 'exit code 3'],
  ])('fails, and does not lint, when actionlint %s', (_name, version, text) => {
    const { ok, lines, calls } = lintWith({}, { version });

    expect(ok).toBe(false);
    expect(lines).toEqual([`\u2717 actionlint: ${text}`]);
    expect(calls).toHaveLength(1);
  });

  it('fails when the lint cannot start, and names the error', () => {
    const { ok, lines } = lintWith({}, { lint: { error: new Error('spawn EPERM'), status: null } });

    expect(ok).toBe(false);
    expect(lines).toEqual(['\u2717 actionlint: spawn EPERM']);
  });
});

/** True when the real actionlint is installed. Where it is not, CI fails and a developer is told. */
function actionlintIsInstalled() {
  const probe = spawnSync('actionlint', ['-version'], { encoding: 'utf8', timeout: 120_000 });
  if (probe.error?.code !== 'ENOENT') return true;
  expect(inCi(), 'actionlint is not installed, and the check in CI must run it').toBe(false);
  console.log('- actionlint: not installed, skipped');
  return false;
}

const CLEAN =
  'on: push\njobs:\n  x:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n';
const BAD = CLEAN.replace('echo ok', `echo "\${{ github.nope }}"`);

describe('the real actionlint', () => {
  it('passes a clean workflow and fails one with a problem', () => {
    if (!actionlintIsInstalled()) return;
    const folder = join(scratch('trialkit-actionlint-'), '.github', 'workflows');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'clean.yml'), CLEAN);
    writeFileSync(join(folder, 'bad.yml'), BAD);
    const lines = [];
    const options = { cwd: join(folder, '..', '..'), log: (line) => lines.push(line) };

    expect(lintWorkflows([join(folder, 'clean.yml')], options)).toBe(true);
    expect(lines).toEqual([]);
    expect(lintWorkflows([join(folder, 'bad.yml')], options)).toBe(false);
    expect(lines.join('\n')).toContain('property "nope" is not defined');
  });

  it('passes the workflows of this repository', () => {
    const folder = join(root, '.github', 'workflows');
    const files = readdirSync(folder)
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => join(folder, name));

    // The notice or the findings go to the log of the test.
    expect(lintWorkflows(files)).toBe(true);
  });
});
