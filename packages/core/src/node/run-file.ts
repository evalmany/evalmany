import { type FileHandle, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { optionNames, rejectUnknownKeys } from '../validate.js';

/** Where a file reporter writes. `jsonlFile`, `junitFile` and other file reporters take it. */
export type RunFileOptions =
  /** Writes `<dir>/<eval name>.<run id>.<extension>`, so two evals, workers or runs never share a file. */
  | { dir: string }
  /** Writes exactly this file. It must not exist: two writers would mix their output. */
  | { path: string };

const RUN_FILE_OPTIONS = optionNames<RunFileOptions>({ dir: true, path: true });

/**
 * For a file reporter: checks the options once, and returns the function that opens the file of one
 * run. The options must have exactly one of `dir` or `path`, as a non-empty string, and no other key;
 * a key whose value is `undefined` counts as not given. Otherwise it throws a `TypeError`, so a wrong
 * option fails when the reporter is created, not at its first run. `reporter` names the caller in
 * error messages, and `extension` ends the file name that `{ dir }` makes. The returned function
 * creates the directory and the file, and resolves to the open handle. A file that exists is an
 * `Error` with the error of the file system as its `cause`.
 */
export function runFileOpener(
  options: RunFileOptions,
  reporter: string,
  extension: string,
): (run: { evalName: string; runId: string }) => Promise<FileHandle> {
  const pathOf = runFilePath(options, reporter, extension);
  return async (run) => {
    const path = pathOf(run);
    await mkdir(dirname(path), { recursive: true });
    try {
      return await open(path, 'wx');
    } catch (error) {
      // Node.js and Bun set `code`; Deno sets the name `AlreadyExists`.
      const { code, name } = error as NodeJS.ErrnoException;
      if (code !== 'EEXIST' && name !== 'AlreadyExists') throw error;
      throw new Error(
        `${reporter}: ${path} already exists; delete it, or use { dir } for one file per run`,
        { cause: error },
      );
    }
  };
}

/** Validates file options and returns each run's path without creating a directory or file. */
export function runFilePath(
  options: RunFileOptions,
  reporter: string,
  extension: string,
): (run: { evalName: string; runId: string }) => string {
  const target = fileTarget(options, reporter);
  return ({ evalName, runId }) =>
    'dir' in target ? join(target.dir, `${slug(evalName)}.${runId}.${extension}`) : target.path;
}

/** The one place that the options name. It never reads a key that is `undefined`. */
function fileTarget(options: RunFileOptions, reporter: string): { dir: string } | { path: string } {
  const given = options ?? {};
  rejectUnknownKeys(reporter, given, RUN_FILE_OPTIONS);
  const { dir, path } = given as Partial<Record<'dir' | 'path', unknown>>;
  if ((dir === undefined) === (path === undefined)) {
    throw new TypeError(`${reporter} needs exactly one of { dir } or { path }`);
  }
  if (dir !== undefined) return { dir: nonEmptyString(reporter, 'dir', dir) };
  return { path: nonEmptyString(reporter, 'path', path) };
}

function nonEmptyString(reporter: string, key: string, value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw new TypeError(`${reporter}: ${key} must be a non-empty string`);
  }
  return value;
}

const MAX_SLUG_BYTES = 200;

/**
 * Keeps letters and digits of any script. Cut at a UTF-8 boundary to leave room for the run id and
 * extension within common file-name limits.
 */
function slug(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N}_.-]+/gu, '-');
  let bytes = 0;
  let end = 0;
  for (const character of cleaned) {
    const point = character.codePointAt(0) as number;
    let size = 1;
    if (point > 0xffff) size = 4;
    else if (point > 0x7ff) size = 3;
    else if (point > 0x7f) size = 2;
    if (bytes + size > MAX_SLUG_BYTES) break;
    bytes += size;
    end += character.length;
  }
  return cleaned.slice(0, end);
}
