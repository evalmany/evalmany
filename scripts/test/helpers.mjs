// What the tests of the scripts share: folders that the test run removes, and files written in them.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach } from 'vitest';

/**
 * A function that makes a new folder in the temporary directory, named from `prefix`, and removes
 * it after the test. The convention in every test file: `const scratch = scratchFolders();` at the
 * top of the file (or in a `describe`, where `afterEach` is allowed), then `scratch('prefix-')`.
 */
export function scratchFolders() {
  const folders = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  });
  return (prefix) => {
    const folder = mkdtempSync(join(tmpdir(), prefix));
    folders.push(folder);
    return folder;
  };
}

/** Writes each `files` entry (a path under `dir` and its text), with the folders it needs. */
export function writeFiles(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

/**
 * The environment of a child that runs `pnpm` as `execpath`. Windows keeps one casing of a
 * variable, so remove every spelling of `npm_execpath` first, or the real pnpm may win.
 */
export function pnpmEnv(execpath, extra = {}) {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_execpath'),
    ),
    npm_execpath: execpath,
    ...extra,
  };
}

/** A Git fixture must not use the checkout, configuration or hooks of the caller. */
export function scratchGit(dir, inherited = process.env) {
  const env = {
    ...Object.fromEntries(
      Object.entries(inherited).filter(([name]) => !name.toUpperCase().startsWith('GIT_')),
    ),
    GIT_CEILING_DIRECTORIES: dir,
    GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  return {
    env,
    git: (...args) =>
      execFileSync('git', ['-C', dir, ...args], {
        env,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 120_000,
      }).trim(),
  };
}
