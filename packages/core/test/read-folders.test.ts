import { readFileSync } from 'node:fs';
import { link, mkdir, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readRuns } from '../src/node/index.js';
import { relative } from '../src/node/internal.js';
import { readSpec, tempDir } from './helpers.js';

// spec/fixtures/read-folders.json lists folders and what `readRuns` finds in them. The Python
// tests run the same file with `read_runs`, so the two readers take the same files, in the same
// order, and keep the same copy of a run that two files hold. Its format is in
// spec/run-files.md.

interface Problem {
  reason?: string;
  reasonStartsWith?: string;
}

interface Row {
  why: string;
  files: Record<string, string>;
  links?: Record<string, string>;
  hardLinks?: Record<string, string>;
  paths: string[];
  expected: { file: string; runs: string[]; problems: Problem[] }[];
  windowsExpected?: Row['expected'];
  posixError?: string;
}

const { cases } = readSpec<{ cases: Row[] }>('fixtures/read-folders.json');
const cleanRun = readFileSync(
  fileURLToPath(new URL('../../../spec/fixtures/read-runs/clean.jsonl', import.meta.url)),
  'utf8',
);
const CLEAN_RUN_ID = '00000000-0000-4000-8000-000000000001';

/** Capability errors on local hosts. Other errors, and all link errors in CI, fail the test. */
const NO_LINK = ['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'];

async function linksWork(kind: 'symbolic' | 'hard'): Promise<boolean> {
  const dir = await tempDir('evalmany-link-');
  const target = join(dir, 'link');
  try {
    if (kind === 'symbolic') {
      await symlink(dir, target, 'dir');
    } else {
      const source = join(dir, 'source');
      await writeFile(source, '');
      await link(source, target);
    }
    return true;
  } catch (error) {
    if (!NO_LINK.includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    const notice = `this machine cannot make a ${kind} link`;
    if (!['', '0', 'false'].includes((process.env['CI'] ?? '').toLowerCase()))
      throw new Error(notice, { cause: error });
    console.warn(notice);
    return false;
  }
}

const canSymlink = await linksWork('symbolic');
const canHardLink = await linksWork('hard');

/** Makes the folder of the row, reads it with its paths, and gives what the reader found. */
async function readFolder(row: Row) {
  const folder = await tempDir('evalmany-folder-');
  for (const [path, runId] of Object.entries(row.files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), cleanRun.replaceAll(CLEAN_RUN_ID, runId));
  }
  for (const [path, target] of Object.entries(row.links ?? {})) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    const to = join(folder, target);
    const isFolder = await stat(to).then(
      (stats) => stats.isDirectory(),
      () => false,
    );
    await symlink(to, join(folder, path), isFolder ? 'dir' : 'file');
  }
  for (const [path, target] of Object.entries(row.hardLinks ?? {})) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await link(join(folder, target), join(folder, path));
  }
  const found: { file: string; runs: string[]; problems: Problem[] }[] = [];
  const paths = row.paths.map((path) => (path === '' ? folder : `${folder}${sep}${path}`));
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
  if (process.platform !== 'win32' && row.posixError !== undefined) {
    await expect(readFolder(row)).rejects.toMatchObject({ code: row.posixError });
    return;
  }
  const { folder, found } = await readFolder(row);
  const expected = (process.platform === 'win32' ? row.windowsExpected : undefined) ?? row.expected;

  expect(found.map(({ file, runs }) => ({ file, runs }))).toEqual(
    expected.map(({ file, runs }) => ({ file, runs })),
  );
  for (const [index, { problems }] of expected.entries()) {
    const actual = found[index]?.problems ?? [];
    expect(actual, expected[index]?.file).toHaveLength(problems.length);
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
  it('has rows for symlinks and hard links', () => {
    expect(cases.length).toBeGreaterThanOrEqual(10);
    expect(cases.filter((row) => row.links !== undefined).length).toBeGreaterThanOrEqual(5);
    expect(cases.some((row) => row.hardLinks !== undefined)).toBe(true);
  });

  for (const row of cases) {
    const unsupported =
      (row.links !== undefined && !canSymlink) || (row.hardLinks !== undefined && !canHardLink);
    it.skipIf(unsupported)(`reads a folder: ${row.why}`, () => check(row));
  }
});

it.skipIf(process.platform !== 'win32')(
  'reads a file once through mixed-case Windows aliases',
  async (context) => {
    const folder = await tempDir('evalmany-case-alias-');
    const file = join(folder, 'MiXeD.jsonl');
    const alias = join(folder, 'mixed.JSONL');
    await writeFile(file, cleanRun);
    const aliasStat = await stat(alias).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (aliasStat === undefined) {
      context.skip('this volume is case-sensitive');
      return;
    }
    const original = await stat(file);
    expect([aliasStat.dev, aliasStat.ino]).toEqual([original.dev, original.ino]);

    const found = [];
    for await (const item of readRuns([alias, file])) found.push(item);

    expect(found.map((item) => item.file)).toEqual([file]);
    expect(found[0]?.runs.map((run) => run.runId)).toEqual([CLEAN_RUN_ID]);
    expect(found[0]?.problems).toEqual([]);
  },
);
