// A dataset read from JSON Lines or CSV has the same cases and hash in both cores.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import fc from 'fast-check';
import { datasetHash, hashedCases } from '../../packages/core/dist/esm/hash.js';
import { readCases } from '../../packages/core/dist/esm/node/index.js';
import { expectSame, reasonOf } from './check.mjs';

const corpus = resolve('spec/fixtures/read-cases');
const fixtures = JSON.parse(readFileSync(join(corpus, 'expected.json'), 'utf8')).files;
const field = fc.string({ maxLength: 24 });
const value = fc.oneof(
  field,
  fc.integer({ min: -1000, max: 1000 }),
  fc.boolean(),
  fc.constant(null),
);
const jsonRows = fc.array(
  fc.record({ input: value, expected: value, tags: fc.array(field, { maxLength: 3 }) }),
  { minLength: 1, maxLength: 8 },
);
const csvRows = fc.array(fc.record({ input: field, expected: field, tags: field, extra: field }), {
  minLength: 1,
  maxLength: 8,
});
const quoted = (text) => `"${text.replaceAll('"', '""')}"`;

async function nodeAnswer(path) {
  try {
    const cases = await readCases(path);
    return {
      ok: {
        cases: JSON.parse(JSON.stringify(hashedCases({ cases }))),
        hash: await datasetHash({ cases }),
      },
    };
  } catch (error) {
    return { err: `${error.name}: ${error.message}` };
  }
}

export function casesProperties(oracle, { directory }) {
  const root = mkdtempSync(join(directory, 'cases-'));
  let counter = 0;
  async function compare(path) {
    const ts = reasonOf(await nodeAnswer(path));
    const py = reasonOf(await oracle.ask({ op: 'cases', path }));
    expectSame(ts, py, path);
  }
  return [
    {
      name: 'cases: shared corpus and dataset hashes',
      runs: 1,
      seed: 81,
      arbitrary: fc.constant(null),
      async predicate() {
        for (const name of Object.keys(fixtures)) {
          await compare(join(corpus, name));
        }
      },
    },
    {
      name: 'cases: generated JSON Lines and hashes',
      runs: 90,
      seed: 82,
      arbitrary: jsonRows,
      async predicate(rows) {
        const path = join(root, `cases-${counter++}.jsonl`);
        const content = rows
          .map((row, index) => JSON.stringify({ id: `c${index}`, ...row }))
          .join('\r\n');
        writeFileSync(path, `\ufeff${content}\r\n`);
        try {
          await compare(path);
        } finally {
          rmSync(path);
        }
      },
    },
    {
      name: 'cases: generated CSV rows and hashes',
      runs: 90,
      seed: 83,
      arbitrary: csvRows,
      async predicate(rows) {
        const path = join(root, `cases-${counter++}.csv`);
        const content = rows.map(({ input, expected, tags, extra }, index) =>
          [`c${index}`, input, expected, tags, extra].map(quoted).join(','),
        );
        writeFileSync(path, `\ufeffid,input,expected,tags,source\r\n${content.join('\r\n')}\r\n`);
        try {
          await compare(path);
        } finally {
          rmSync(path);
        }
      },
    },
    {
      name: 'cases: quoted CSV field across file chunks',
      runs: 1,
      seed: 84,
      arbitrary: fc.constant(null),
      async predicate() {
        const path = join(root, `cases-${counter++}.csv`);
        writeFileSync(path, `id,input\r\nlarge,"${'x'.repeat(200_000)},\r\n""quoted"""\r\n`);
        try {
          await compare(path);
        } finally {
          rmSync(path);
        }
      },
    },
  ];
}
