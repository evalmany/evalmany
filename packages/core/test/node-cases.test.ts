import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { datasetHash, hashedCases } from '../src/hash.js';
import { readCases } from '../src/node/index.js';
import type { EvalCase } from '../src/types.js';
import { growth, LIMIT } from './growth.js';
import { readSpec } from './helpers.js';

const folder = fileURLToPath(new URL('../../../spec/fixtures/read-cases/', import.meta.url));
interface Fixture {
  cases?: EvalCase<unknown, unknown>[];
  hash?: string;
  error?: { line: number; reason: string };
}
const fixtures = readSpec<{ files: Record<string, Fixture> }>(
  'fixtures/read-cases/expected.json',
).files;

const readerErrors = readSpec<{
  extensions: { path: string; message: string }[];
  unreadable: { suffix: string; entry: 'missing' | 'directory'; message: string }[];
}>('fixtures/read-cases/errors.json');
describe('readCases shared file corpus', () => {
  it('returns JSON Lines and CSV cases synchronously', () => {
    expect(Array.isArray(readCases(join(folder, 'valid.jsonl')))).toBe(true);
    expect(Array.isArray(readCases(join(folder, 'valid.csv')))).toBe(true);
  });

  it('rejects an empty path before opening a file', () => {
    expect(() => readCases('')).toThrow('readCases: path must be a non-empty string');
  });

  it.each(readerErrors.extensions)('shares the extension error for $path', ({ path, message }) => {
    expect(() => readCases(path)).toThrow(message.replace('{fn}', 'readCases'));
    expect(() => readCases(path)).toThrow(TypeError);
  });

  it.each(readerErrors.unreadable)(
    'keeps the cause of an unreadable $entry $suffix',
    async (row) => {
      const directory = await mkdtemp(join(tmpdir(), 'trialkit-read-cases-'));
      const file = join(directory, `entry${row.suffix}`);
      try {
        if (row.entry === 'directory') await mkdir(file);
        let error: unknown;
        try {
          readCases(file);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe(row.message.replace('{file}', file));
        expect((error as Error).cause).toBeDefined();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('covers every file in the corpus', async () => {
    const names = (await readdir(folder)).filter((name) => /\.(jsonl|csv)$/.test(name));
    expect(names.sort()).toEqual(Object.keys(fixtures).sort());
  });

  for (const [name, fixture] of Object.entries(fixtures)) {
    it(name, async () => {
      const file = join(folder, name);
      if (fixture.error) {
        const { line, reason } = fixture.error;
        expect(() => readCases(file)).toThrow(
          `${file}:${line}: ${reason.replaceAll('{file}', file)}`,
        );
      } else {
        const cases = readCases(file);
        expect(JSON.parse(JSON.stringify(hashedCases({ cases })))).toEqual(fixture.cases);
        expect(await datasetHash({ cases })).toBe(fixture.hash);
      }
    });
  }

  it('hashes file cases the same as inline cases', async () => {
    const cases = readCases(join(folder, 'valid.jsonl'));
    expect(await datasetHash({ cases })).toBe(
      await datasetHash({ cases: fixtures['valid.jsonl']?.cases ?? [] }),
    );
  });

  it('rejects an empty file, missing input and unknown extensions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-cases-'));
    try {
      const empty = join(directory, 'empty.jsonl');
      const missing = join(directory, 'missing.jsonl');
      await writeFile(empty, ' \t\n');
      await writeFile(missing, '{"id":"x"}\n');
      expect(() => readCases(empty)).toThrow(`${empty}:1: the file has no cases`);
      expect(() => readCases(missing)).toThrow(`${missing}:1: dataset.cases[0].input is required`);
      expect(() => readCases(join(directory, 'file.txt'))).toThrow('file.txt');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps long quoted CSV values and embedded line ends', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-csv-stream-'));
    try {
      const file = join(directory, 'large.csv');
      const prefix = 'x'.repeat(200_000);
      await writeFile(file, `id,input,expected\r\nlarge,"${prefix},\r\n""quoted""",ok\r\n`);
      expect(readCases(file)).toEqual([
        { id: 'large', input: `${prefix},\r\n"quoted"`, expected: 'ok' },
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  // The reader takes time in proportion to the size of the file: a row costs the same in a large
  // file as in a small one. The method, and why this test has no time limit, are in `growth.ts`.
  it('costs the same for a row in a large file as in a small one', { timeout: 0 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-cases-scale-'));
    try {
      const readerOf = (size: number) => {
        const file = join(directory, `cases-${size}.jsonl`);
        const lines = Array.from({ length: size }, (_, id) => `{"id":"c${id}","input":${id}}\n`);
        writeFileSync(file, lines.join(''));
        return async () => {
          expect(readCases(file)).toHaveLength(size);
        };
      };
      const sizes = { small: 10_000, large: 80_000, total: 160_000 };
      expect(await growth(readerOf, sizes)).toBeLessThan(LIMIT);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
