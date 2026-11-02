import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { readRuns } from '../src/node/index.js';
import { readSpec } from './helpers.js';

// spec/fixtures/read-folders.json lists folders and what `readRuns` finds in them. The Python
// tests run the same file with `read_runs`, so the two readers take the same files, in the same
// order, and keep the same copy of a run that two files hold. Its format is in spec/README.md.

interface Problem {
  reason?: string;
  reasonStartsWith?: string;
}

interface Row {
  why: string;
  files: Record<string, string>;
  links?: Record<string, string>;
  paths: string[];
  expected: { file: string; runs: string[]; problems: Problem[] }[];
}

const { cases } = readSpec<{ cases: Row[] }>('fixtures/read-folders.json');
const cleanRun = readFileSync(
  fileURLToPath(new URL('../../../spec/fixtures/read-runs/clean.jsonl', import.meta.url)),
  'utf8',
);
const CLEAN_RUN_ID = '00000000-0000-4000-8000-000000000001';

const tempDirs: string[] = [];
afterAll(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))));

/** True when this machine lets a test make a symlink: Windows asks for a privilege. */
async function symlinksWork(): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-link-'));
  tempDirs.push(dir);
  try {
    await symlink(dir, join(dir, 'link'), 'dir');
    return true;
  } catch {
    return false;
  }
}
const canSymlink = await symlinksWork();

/** Makes the folder of the row, reads it with its paths, and gives what the reader found. */
async function readFolder(row: Row) {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-folder-'));
  tempDirs.push(folder);
  for (const [path, runId] of Object.entries(row.files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), cleanRun.replaceAll(CLEAN_RUN_ID, runId));
  }
  for (const [path, target] of Object.entries(row.links ?? {})) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    const to = join(folder, target);
    const isFolder = await stat(to).then(
      (found) => found.isDirectory(),
      () => false,
    );
    await symlink(to, join(folder, path), isFolder ? 'dir' : 'file');
  }
  const found: { file: string; runs: string[]; problems: Problem[] }[] = [];
  const paths = row.paths.map((path) => (path === '' ? folder : join(folder, path)));
  for await (const item of readRuns(paths)) {
    found.push({
      file: relative(folder, item.file).split(sep).join('/'),
      runs: item.runs.map((run) => run.runId),
      problems: item.problems,
    });
  }
  return { folder, found };
}

/** The reason that the row expects, with the paths of the folder in it. */
function expectedReason(reason: string, folder: string): string {
  return reason.replace(/\{file:([^}]*)\}/g, (_, name: string) => join(folder, name));
}

async function check(row: Row): Promise<void> {
  const { folder, found } = await readFolder(row);

  expect(found.map(({ file, runs }) => ({ file, runs }))).toEqual(
    row.expected.map(({ file, runs }) => ({ file, runs })),
  );
  for (const [index, { problems }] of row.expected.entries()) {
    const actual = found[index]?.problems ?? [];
    expect(actual, row.expected[index]?.file).toHaveLength(problems.length);
    for (const [at, problem] of problems.entries()) {
      const reason = actual[at]?.reason ?? '';
      if (problem.reasonStartsWith !== undefined) {
        expect(reason.startsWith(problem.reasonStartsWith), reason).toBe(true);
      } else {
        expect(reason).toBe(expectedReason(problem.reason ?? '', folder));
      }
    }
  }
}

describe('read-folders.json', () => {
  it('has rows, and a row for the rules about symlinks', () => {
    expect(cases.length).toBeGreaterThanOrEqual(10);
    expect(cases.filter((row) => row.links !== undefined).length).toBeGreaterThanOrEqual(5);
  });

  it.each(cases.filter((row) => row.links === undefined).map((row) => [row.why, row] as const))(
    'reads a folder: %s',
    async (_, row) => {
      await check(row);
    },
  );

  describe.skipIf(!canSymlink)('with symlinks', () => {
    it.each(cases.filter((row) => row.links !== undefined).map((row) => [row.why, row] as const))(
      'reads a folder: %s',
      async (_, row) => {
        await check(row);
      },
    );
  });
});
