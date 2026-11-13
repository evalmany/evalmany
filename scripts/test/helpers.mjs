// What the tests of the scripts share: folders that the test run removes, and files written in them.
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
