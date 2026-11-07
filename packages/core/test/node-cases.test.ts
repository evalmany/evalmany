import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { datasetHash, hashedCases } from '../src/hash.js';
import { casesFromRows, readCases } from '../src/node/index.js';
import type { EvalCase } from '../src/types.js';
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

async function fastest(file: string): Promise<number> {
  const timings: number[] = [];
  for (let trial = 0; trial < 3; trial++) {
    const start = performance.now();
    await readCases(file);
    timings.push(performance.now() - start);
  }
  return Math.min(...timings);
}

describe('readCases shared file corpus', () => {
  it('covers every file in the corpus', async () => {
    const names = (await readdir(folder)).filter((name) => /\.(jsonl|csv)$/.test(name));
    expect(names.sort()).toEqual(Object.keys(fixtures).sort());
  });

  for (const [name, fixture] of Object.entries(fixtures)) {
    it(name, async () => {
      const file = join(folder, name);
      if (fixture.error) {
        const { line, reason } = fixture.error;
        await expect(readCases(file)).rejects.toThrow(
          `${file}:${line}: ${reason.replaceAll('{file}', file)}`,
        );
      } else {
        const cases = await readCases(file);
        expect(JSON.parse(JSON.stringify(hashedCases({ cases })))).toEqual(fixture.cases);
        expect(await datasetHash({ cases })).toBe(fixture.hash);
      }
    });
  }

  it('hashes file cases the same as inline cases', async () => {
    const cases = await readCases(join(folder, 'valid.jsonl'));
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
      await expect(readCases(empty)).rejects.toThrow(`${empty}:1: the file has no cases`);
      await expect(readCases(missing)).rejects.toThrow(
        `${missing}:1: dataset.cases[0].input is required`,
      );
      await expect(readCases(join(directory, 'file.txt'))).rejects.toThrow('file.txt');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('keeps quoted CSV values across stream chunks', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-csv-stream-'));
    try {
      const file = join(directory, 'large.csv');
      const prefix = 'x'.repeat(200_000);
      await writeFile(file, `id,input,expected\r\nlarge,"${prefix},\r\n""quoted""",ok\r\n`);
      expect(await readCases(file)).toEqual([
        { id: 'large', input: `${prefix},\r\n"quoted"`, expected: 'ok' },
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('takes linear time as the input grows fourfold', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'trialkit-cases-scale-'));
    try {
      const file = join(directory, 'cases.jsonl');
      const lines = Array.from({ length: 2000 }, (_, id) => `{"id":"c${id}","input":${id}}\n`);
      await writeFile(file, lines.join(''));
      const small = await fastest(file);
      const more = Array.from(
        { length: 6000 },
        (_, id) => `{"id":"c${id + 2000}","input":${id}}\n`,
      );
      await writeFile(file, lines.concat(more).join(''));
      const large = await fastest(file);
      expect(large / small).toBeLessThan(8);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('casesFromRows', () => {
  it('uses the existing row validation at supplied source lines', () => {
    expect(casesFromRows([{ id: 'kept', input: null, skip: null }], 'cases.yaml', [4])).toEqual([
      { id: 'kept', input: null },
    ]);
    expect(() => casesFromRows([{ id: 'missing-input' }], 'cases.yaml', [8])).toThrow(
      'cases.yaml:8: dataset.cases[0].input is required',
    );
    expect(() => casesFromRows([], 'cases.yaml')).toThrow('cases.yaml:1: the file has no cases');
    expect(() => casesFromRows([{ id: 'kept', input: null }], 'cases.yaml', [0])).toThrow(
      'casesFromRows: lines must be one positive integer per row, got [0]',
    );
  });
});
