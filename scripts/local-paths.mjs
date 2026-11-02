// Finds the path of a local machine in the data files that the repository commits: the JSON and JSON
// Lines files of `examples/` and `spec/` (cassettes, histories, fixtures). The stack of an error in
// a recorded run lists the folders of the machine that ran it, and the name of its user
// (`C:\Users\<name>\...`, `/home/<name>/...`). `pnpm check:docs` runs the check (check-docs.mjs).
//
// The pattern reads the text of the file as it is. A JSON file writes the backslash of a Windows path
// as two characters, and `\n` after a colon is a new line, not a path. A drive letter must stand
// alone (`E:/`), so that `https://` does not match, and `/home/` and `/Users/` must not continue a
// URL or a longer path (`https://example.com/home/`).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const repoRoot = join(import.meta.dirname, '..');

const LOCAL_PATH =
  /(?<![A-Za-z0-9])[A-Za-z]:(?:\/|\\\\)|file:\/\/\/|(?<![\w.~%-])\/(?:home|Users)\//;

/** The first local path in a text, as `{ line, text }`: the line number and the line from the match. */
export function findLocalPath(text) {
  const match = LOCAL_PATH.exec(text);
  if (!match) return undefined;
  const line = text.slice(0, match.index).split('\n').length;
  const end = text.indexOf('\n', match.index);
  const stop = end === -1 ? text.length : end;
  return { line, text: text.slice(match.index, Math.min(stop, match.index + 60)) };
}

/**
 * The JSON and JSON Lines files of `examples/` and `spec/` that Git tracks or would add, relative to
 * the Git repository at `root`. It throws when there is none, so that a check never passes on nothing.
 */
export function dataFiles(root = repoRoot) {
  const listed = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'examples', 'spec'],
    { cwd: root, encoding: 'utf8' },
  );
  const files = [...new Set(listed.split('\0'))].filter(
    (file) => /\.jsonl?$/.test(file) && existsSync(join(root, file)),
  );
  if (files.length === 0)
    throw new Error(`Git lists no JSON file in examples/ or spec/ of ${root}`);
  return files;
}

/** One problem for each file that holds a local path. The paths of `files` are relative to `root`. */
export function localPathProblems(files = dataFiles(), root = repoRoot) {
  return files.flatMap((file) => {
    const found = findLocalPath(readFileSync(join(root, file), 'utf8'));
    return found ? [`${file}:${found.line}: a local path: ${found.text}`] : [];
  });
}
