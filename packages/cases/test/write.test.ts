import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { EvalCase } from '@trialkit/core';
import { readCases } from '@trialkit/core/node';
import { canonicalJson } from '@trialkit/core/util';
import fc from 'fast-check';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { writeCases } from '../src/write.js';
import { readYamlCases } from '../src/yaml.js';
import { tempFolder } from './helpers.js';

// Vitest does not transform .cts. Built-entry tests exercise the real CJS resolver.
vi.mock('../src/parser.cjs', async () => {
  const runtime = await vi.importActual<{ createRequire: typeof createRequire }>('node:module');
  return { requireFromModule: runtime.createRequire(import.meta.url) };
});

// The fixtures are shared with the Python tests: python/cases/tests/test_write.py.
const fixture = JSON.parse(
  readFileSync(
    new URL('../../../spec/fixtures/write-cases/expected.json', import.meta.url),
    'utf8',
  ),
) as {
  files: FileRow[];
  errors: ErrorRow[];
  yamlStyles: StyleRow[];
  escapedCharacters: string[];
};

interface FileRow {
  why: string;
  path: string;
  rows: unknown;
  jsonl: string;
  yamlError?: string;
}

interface ErrorRow {
  why: string;
  path: string;
  rows: unknown;
  error: { class: 'TypeError'; message: string };
}

interface StyleRow {
  why: string;
  text: string;
  style: 'block' | 'double-quoted' | 'plain';
}

const requireFromTest = createRequire(import.meta.url);
const newFolder = () => tempFolder('trialkit-write-cases-');
let propertyWork: Promise<void> | undefined;

afterEach(async () => {
  // A timed-out property must settle before mocks are reset or its files are removed.
  await propertyWork?.catch(() => {});
  propertyWork = undefined;
  vi.doMock('../src/parser.cjs', () => ({ requireFromModule: requireFromTest }));
  vi.doUnmock('node:fs/promises');
  vi.resetModules();
}, 300_000);

/** The tags of a fixture: `$number`, `$repeatString` and `$nested`. */
function nested(levels: number): unknown {
  let value: unknown = [];
  for (let level = 1; level < levels; level++) value = [value];
  return value;
}

/** The data of a fixture tag: `$repeatString` and `$nested` have these fields. */
interface TagData {
  text: string;
  count: number;
  levels: number;
}

function revive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(revive);
  if (typeof value !== 'object' || value === null) return value;
  const entries = Object.entries(value);
  const [first] = entries;
  if (entries.length === 1 && first !== undefined) {
    const [tag, data] = first;
    // The fixtures are ours: a tag has the data that the spec README names for it.
    const fields = data as TagData;
    if (tag === '$number') return Number(data);
    if (tag === '$repeatString') return fields.text.repeat(fields.count);
    if (tag === '$nested') return nested(fields.levels);
  }
  return Object.fromEntries(entries.map(([key, member]) => [key, revive(member)]));
}

const rowsOf = (value: unknown) => revive(value) as EvalCase<unknown, unknown>[];

/** The values that the readers give back for the rows: no `null` field and no empty container. */
function plain(cases: readonly EvalCase<unknown, unknown>[]): unknown {
  return JSON.parse(JSON.stringify(cases));
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error('the call did not throw');
}

// The I/O cases have a hang guard, not a speed requirement.
describe('the shared fixtures', { timeout: 300_000 }, () => {
  it.each(fixture.files)('writes JSON Lines: $why', async ({ rows, jsonl }) => {
    const path = join(newFolder(), 'draft.jsonl');

    await writeCases(path, rowsOf(rows));

    expect(readFileSync(path, 'utf8')).toBe(jsonl);
    // The reader of JSON Lines reads back the cases that were written.
    expect(plain(readCases(path))).toEqual(
      jsonl
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line)),
    );
  });

  it.each(fixture.errors)('refuses: $why', async ({ path, rows, error }) => {
    const folder = newFolder();
    const target = path === '' ? '' : join(folder, path);

    const thrown = await failure(writeCases(target, rowsOf(rows)));

    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.message).toBe(
      error.message
        .replaceAll('{fn}', 'writeCases')
        .replaceAll('{shownPath}', JSON.stringify(target)),
    );
    // A refused call leaves no file.
    if (target !== '') expect(existsSync(target)).toBe(false);
  });
});

describe.each(['jsonl', 'yaml'] as const)('the materialized %s draft', (format) => {
  const read = format === 'yaml' ? readYamlCases : readCases;
  const target = () => join(newFolder(), `draft.${format}`);

  it('refuses a wire row without input before creating the file', async () => {
    const path = target();
    const thrown = await failure(
      writeCases(path, [
        { id: 'a', input: null },
        { id: 'b', input: undefined },
      ]),
    );
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.message).toBe('writeCases rows: row 2: dataset.cases[1].input is required');
    expect(existsSync(path)).toBe(false);
  });

  it('reports the original row when materialization throws', async () => {
    const path = target();
    const toJSON = vi
      .fn()
      .mockReturnValueOnce('ok')
      .mockImplementation(() => {
        throw new Error('cannot convert the second row');
      });
    const thrown = await failure(
      writeCases(path, [
        { id: 'a', input: null },
        { id: 'b', input: { toJSON } },
      ]),
    );
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.message).toBe('writeCases rows: row 2: cannot convert the second row');
    expect(existsSync(path)).toBe(false);
  });

  it.each([{ bad: [] }, { source: 'changed' }])(
    'writes only owned metadata, without calling a non-enumerable hook (%j)',
    async (returned) => {
      const path = target();
      const hook = vi.fn(() => returned);
      // casesFromRows snapshots own enumerable metadata before the writer materializes the row.
      // The metadata hook is outside that snapshot, even when its result would be valid.
      const metadata = Object.defineProperty({ source: 'review' }, 'toJSON', { value: hook });
      await writeCases(path, [
        { id: 'a', input: 'first' },
        { id: 'b', input: { toJSON: () => null }, metadata },
      ]);
      expect(read(path)).toEqual([
        { id: 'a', input: 'first' },
        { id: 'b', input: null, metadata: { source: 'review' } },
      ]);
      expect(hook).not.toHaveBeenCalled();
    },
  );

  it.each(['own', 'nested', 'non-record'] as const)(
    'rejects %s enumerable metadata hooks without calling them',
    async (position) => {
      const path = target();
      const toJSON = vi.fn(() => ({ source: 'changed' }));
      const method = { toJSON };
      const metadata = {
        own: method,
        nested: { value: method },
        'non-record': Object.assign([], method),
      }[position];
      const thrown = await failure(
        writeCases(path, [{ id: 'a', input: null, metadata: metadata as never }]),
      );
      expect(toJSON).not.toHaveBeenCalled();
      expect(thrown.message).toBe(
        'writeCases rows: row 1: dataset.cases[0].metadata must map strings to strings, finite numbers or booleans',
      );
      expect(existsSync(path)).toBe(false);
    },
  );

  it('does not serialize a value thrown by a metadata getter', async () => {
    const path = target();
    const toJSON = vi.fn(() => ({ source: 'changed' }));
    const getPrototypeOf = vi.fn((): never => {
      throw new Error('a thrown value must not be inspected');
    });
    const thrownValue = new Proxy({ toJSON }, { getPrototypeOf });
    const metadata = {
      toJSON,
      get other(): never {
        throw thrownValue;
      },
    };
    const thrown = await failure(
      writeCases(path, [{ id: 'a', input: null, metadata: metadata as never }]),
    );
    expect(toJSON).not.toHaveBeenCalled();
    expect(getPrototypeOf).not.toHaveBeenCalled();
    expect(thrown.message).toBe(
      'writeCases rows: row 1: dataset.cases[0].metadata could not be read',
    );
    expect(existsSync(path)).toBe(false);
  });

  it('omits a null expected before conversion, not after a JSON hook', async () => {
    const path = target();
    await writeCases(path, [
      { id: 'absent', input: null, expected: null },
      { id: 'converted', input: null, expected: { toJSON: () => null } },
    ]);
    const text = readFileSync(path, 'utf8');
    expect(text).toBe(
      format === 'yaml'
        ? 'cases:\n  - id: absent\n    input: null\n  - id: converted\n    input: null\n    expected: null\n'
        : '{"id":"absent","input":null}\n{"expected":null,"id":"converted","input":null}\n',
    );
    expect(read(path)).toEqual([
      { id: 'absent', input: null },
      { id: 'converted', input: null },
    ]);
  });

  it.each(['input', 'expected'] as const)('checks the materialized depth of %s', async (field) => {
    for (const depth of [61, 62]) {
      const path = target();
      const snapshot = nested(depth);
      const row = { id: 'a', input: null, [field]: { toJSON: () => snapshot } };
      if (format === 'yaml' && depth === 62) {
        const thrown = await failure(writeCases(path, [row]));
        expect(thrown.message).toBe('writeCases rows: row 1: nested deeper than 64 levels');
        expect(existsSync(path)).toBe(false);
      } else {
        await writeCases(path, [row]);
        expect(read(path)).toEqual([{ id: 'a', input: null, [field]: snapshot }]);
      }
    }
  });
});

describe('JSON Lines', { timeout: 300_000 }, () => {
  it('writes UTF-8 with LF, no byte order mark and a final LF', async () => {
    const path = join(newFolder(), 'draft.jsonl');

    await writeCases(path, [
      { id: 'a', input: 'caf\u00e9\r\nline' },
      { id: 'b', input: '\u{1F600}' },
    ]);

    const bytes = readFileSync(path);
    expect([...bytes.subarray(0, 3)]).toEqual([...Buffer.from('{"i')]);
    expect(bytes.includes(0x0d)).toBe(false);
    expect(bytes.at(-1)).toBe(0x0a);
    expect(bytes.toString('utf8')).toContain('caf\u00e9\\r\\nline');
  });

  it('does not change the rows that it was given', async () => {
    const rows = [{ id: 'a', input: { b: 1, a: [1] }, expected: null, tags: [], metadata: {} }];
    const copy = structuredClone(rows);

    await writeCases(join(newFolder(), 'draft.jsonl'), rows as never);

    expect(rows).toEqual(copy);
  });

  it('needs no YAML parser', async () => {
    // A fresh module graph is required to simulate an absent optional peer.
    vi.resetModules();
    vi.doMock('../src/parser.cjs', () => ({
      requireFromModule: () => {
        throw Object.assign(new Error("Cannot find module 'yaml'"), { code: 'MODULE_NOT_FOUND' });
      },
    }));
    const { writeCases: writeWithoutParser } = await import('../src/write.js');
    const path = join(newFolder(), 'draft.jsonl');

    await writeWithoutParser(path, [{ id: 'a', input: 'x' }]);

    expect(readFileSync(path, 'utf8')).toBe('{"id":"a","input":"x"}\n');
  });
});

describe('a file that exists', { timeout: 300_000 }, () => {
  it.each(['draft.jsonl', 'draft.yaml', 'draft.yml'])(
    'is never overwritten or extended (%s)',
    async (name) => {
      const path = join(newFolder(), name);
      writeFileSync(path, 'kept as it is\n');

      const error = await failure(writeCases(path, [{ id: 'a', input: 'x' }]));

      expect(error.message).toBe(
        `writeCases: ${path} already exists; write to a new path, or delete the file first`,
      );
      expect(readFileSync(path, 'utf8')).toBe('kept as it is\n');
    },
  );

  it('is not touched when the same call is made twice', async () => {
    const path = join(newFolder(), 'draft.jsonl');
    await writeCases(path, [{ id: 'a', input: 'first' }]);
    const before = readFileSync(path, 'utf8');
    utimesSync(path, new Date(2020, 0, 1), new Date(2020, 0, 1));

    await failure(writeCases(path, [{ id: 'b', input: 'second' }]));

    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(readFileSync(path, 'utf8')).not.toContain('second');
  });

  it('is refused even when it is empty', async () => {
    const path = join(newFolder(), 'draft.jsonl');
    writeFileSync(path, '');

    await failure(writeCases(path, [{ id: 'a', input: 'x' }]));

    expect(readFileSync(path, 'utf8')).toBe('');
  });

  it('does not make a folder: a missing folder is an error, and no file appears', async () => {
    const path = join(newFolder(), 'missing', 'draft.jsonl');

    const error = await failure(writeCases(path, [{ id: 'a', input: 'x' }]));

    expect(error).toMatchObject({ code: 'ENOENT' });
    expect(existsSync(join(path, '..'))).toBe(false);
  });
});

/**
 * `writeCases` from a fresh module graph in which a write fails with `ENOSPC`. With `deleteError`,
 * a delete fails with that error too. The graph is fresh because only a new one takes the replaced
 * file system calls; `afterEach` puts the real ones back.
 */
async function writeCasesOnFullDisk(deleteError?: {
  code: string;
  message: string;
}): Promise<typeof writeCases> {
  vi.resetModules();
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const real = await importOriginal<typeof FsPromises>();
    return {
      ...real,
      open: async (file: string, flags: string) => {
        const handle = await real.open(file, flags);
        return new Proxy(handle, {
          get(target, key) {
            if (key === 'writeFile') {
              return async () => {
                throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
              };
            }
            const member = Reflect.get(target, key);
            return typeof member === 'function' ? member.bind(target) : member;
          },
        });
      },
      unlink:
        deleteError === undefined
          ? real.unlink
          : async () => {
              throw Object.assign(new Error(deleteError.message), { code: deleteError.code });
            },
    };
  });
  return (await import('../src/write.js')).writeCases;
}

describe('a write that fails', { timeout: 300_000 }, () => {
  it('deletes the file that it made, and no other file', async () => {
    const folder = newFolder();
    const other = join(folder, 'other.yaml');
    writeFileSync(other, 'cases: []\n');
    const writeFailing = await writeCasesOnFullDisk();
    const path = join(folder, 'draft.jsonl');

    const error = await failure(writeFailing(path, [{ id: 'a', input: 'x' }]));

    expect(error.message).toBe('no space left on device');
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(other, 'utf8')).toBe('cases: []\n');
  });

  it('names the draft that it could not delete, with the write error as the cause', async () => {
    const path = join(newFolder(), 'draft.jsonl');
    const writeFailing = await writeCasesOnFullDisk({
      code: 'EPERM',
      message: 'operation not permitted',
    });

    const error = await failure(writeFailing(path, [{ id: 'a', input: 'x' }]));

    expect(error.message).toBe(
      `writeCases: the write failed (no space left on device), and the partial draft ${path} could not be deleted (operation not permitted); delete it by hand`,
    );
    expect(error.cause).toMatchObject({ code: 'ENOSPC' });
    expect(existsSync(path)).toBe(true);
  });

  it('throws the write error as it is when the draft is gone already', async () => {
    const path = join(newFolder(), 'draft.jsonl');
    const writeFailing = await writeCasesOnFullDisk({
      code: 'ENOENT',
      message: 'no such file or directory',
    });

    const error = await failure(writeFailing(path, [{ id: 'a', input: 'x' }]));

    expect(error.message).toBe('no space left on device');
    expect(error).toMatchObject({ code: 'ENOSPC' });
    expect(error.cause).toBeUndefined();
  });
});

describe('YAML', { timeout: 300_000 }, () => {
  const rows = (): EvalCase<unknown, unknown>[] => [
    {
      id: 'ticket-1',
      input: 'The customer was charged twice.\nFind the duplicate invoice and refund it.',
      expected: 'billing',
      tags: ['generated'],
      metadata: { generated: true, 'generation.model': 'openai:gpt-5', 'generation.seed': 7 },
    },
    {
      id: 'ticket-2',
      input: { question: 'Where is my order?', ids: [1, 2.5, null] },
      expected: ['a'],
    },
    { id: 'ticket-3', input: 'No reference answer here' },
  ];

  it('writes a document that readYamlCases reads back', async () => {
    const path = join(newFolder(), 'draft.yaml');

    await writeCases(path, rows());

    expect(readYamlCases(path)).toEqual(rows());
    expect(readFileSync(path, 'utf8').startsWith('cases:\n  - id: ticket-1\n')).toBe(true);
  });

  it('writes a .yml file as YAML too', async () => {
    const path = join(newFolder(), 'draft.yml');

    await writeCases(path, rows());

    expect(readYamlCases(path)).toEqual(rows());
  });

  it.each(fixture.files)(
    'checks the YAML draft: $why',
    async ({ rows: draft, jsonl, yamlError }) => {
      const path = join(newFolder(), 'draft.yaml');
      if (yamlError !== undefined) {
        const error = await failure(writeCases(path, rowsOf(draft)));
        expect(error).toBeInstanceOf(TypeError);
        expect(error.message).toBe(yamlError.replace('{fn}', 'writeCases'));
        expect(existsSync(path)).toBe(false);
      } else {
        await writeCases(path, rowsOf(draft));
        expect(plain(readYamlCases(path))).toEqual(
          jsonl
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line)),
        );
      }
    },
  );

  it('writes text with several lines as a block, and keeps long lines whole', async () => {
    const path = join(newFolder(), 'draft.yaml');
    const longLine = `${'word '.repeat(80)}end`;

    await writeCases(path, [{ id: 'a', input: `first\nsecond\n${longLine}` }]);

    const text = readFileSync(path, 'utf8');
    expect(text).toContain('input: |');
    expect(text).toContain(`    ${longLine}\n`);
    expect(readYamlCases(path)[0]?.input).toBe(`first\nsecond\n${longLine}`);
  });

  it.each(fixture.yamlStyles)('writes a $style scalar: $why', async ({ text, style }) => {
    const path = join(newFolder(), 'draft.yaml');

    await writeCases(path, [{ id: 'a', input: text }]);

    // A block has a chomping sign at most, never an indentation indicator.
    const headers = { block: /^ +input: \|[-+]?\n/m, 'double-quoted': /^ +input: "/m };
    const written = readFileSync(path, 'utf8');
    if (style === 'plain') expect(written).toContain(`input: ${text}\n`);
    else expect(written).toMatch(headers[style]);
    expect(readYamlCases(path)[0]?.input).toBe(text);
  });

  it('writes an object that appears twice twice, with no anchor and no alias', async () => {
    const shared = { a: [1, 2], b: 'x' };
    const path = join(newFolder(), 'draft.yaml');

    await writeCases(path, [
      { id: 'one', input: shared, expected: shared },
      { id: 'two', input: shared },
    ]);

    const text = readFileSync(path, 'utf8');
    expect(text).not.toMatch(/&|\*|<</);
    expect(readYamlCases(path).map(({ input }) => input)).toEqual([shared, shared]);
  });

  it.each(fixture.escapedCharacters)(
    'escapes the character %j, which another YAML reader could take for a line break or a mark',
    async (char) => {
      const path = join(newFolder(), 'draft.yaml');

      await writeCases(path, [{ id: 'a', input: `x${char}y` }]);

      expect(readFileSync(path, 'utf8')).not.toContain(char);
      expect(readYamlCases(path)[0]?.input).toBe(`x${char}y`);
    },
  );

  it.each([
    '2001-12-14',
    '2001-12-14t21:59:43.10-05:00',
    '2001-1-1',
    '1e3',
    '010',
    '0x1F',
    '0o17',
    '.inf',
    '-.INF',
    '.nan',
    '+1',
    '-',
    '- item',
    '?',
    '? x',
    '! tag',
    '&anchor',
    '*alias',
    '|',
    '>',
    '%',
    '@x',
    '`x',
    'a: b',
    'a #b',
    '# comment',
    '[a]',
    '{a: b}',
    'yes',
    'No',
    'ON',
    'off',
    'y',
    'N',
    'true',
    'False',
    'null',
    'Null',
    '~',
    '=',
    '<<',
    '',
    ' ',
    '  leading',
    'trailing  ',
    '\t',
    'tab\tinside',
    'new\nline',
    'new\r\nline',
    'cr\rline',
    '\n',
    '\n\ntrailing newlines\n\n',
    ' starts with space\nsecond',
    'ends with space \nsecond',
    '\u0085',
    'a\u2028b',
    'a\u2029b',
    '\ufeff',
    'a\ufeffb',
    '\u0001',
    '\u007f',
    '\u00a0',
    'caf\u00e9',
    '\u{1F600}',
    '"quoted"',
    "it's",
    'back\\slash',
    '12345678901234567890',
    '1_000',
    'Infinity',
    'NaN',
    'null\nsecond line',
    '2001-12-14\nsecond line',
  ])('reads back the text %j as the same text', async (text) => {
    const path = join(newFolder(), 'draft.yaml');
    const metadata = { [text === '' ? 'empty' : text]: text, plain: 'x' };

    await writeCases(path, [
      { id: 'a', input: [text, { [text]: text }], expected: text, metadata },
    ]);

    const [read] = readYamlCases(path);
    expect(read?.input).toEqual([text, { [text]: text }]);
    expect(read?.expected).toBe(text);
    expect(read?.metadata).toEqual(metadata);
  });

  it.each([
    0,
    1,
    -1,
    0.1,
    -0.5,
    1.5e300,
    5e-324,
    1e21,
    1e-7,
    2 ** 53 - 1,
    2 ** 53,
    2 ** 53 + 2,
    -(2 ** 53),
    1e16,
    123456789012345680000,
    Number.MAX_VALUE,
  ])('reads back the number %s as the same number', async (value) => {
    const path = join(newFolder(), 'draft.yaml');

    await writeCases(path, [{ id: 'a', input: value, expected: [value] }]);

    const [read] = readYamlCases(path);
    expect(read?.input).toBe(value);
    expect(read?.expected).toEqual([value]);
  });

  it.each([
    [2 ** 53 - 1, '9007199254740991'],
    [-(2 ** 53 - 1), '-9007199254740991'],
    [2 ** 53, '9.007199254740992e+15'],
    [2 ** 60, '1.152921504606847e+18'],
    [123456789012345680000, '1.2345678901234568e+20'],
  ])(
    'writes the whole number %s as %s: a number that is no safe integer gets exponent notation',
    async (value, text) => {
      const path = join(newFolder(), 'draft.yaml');

      await writeCases(path, [{ id: 'a', input: value }]);

      expect(readFileSync(path, 'utf8')).toContain(`input: ${text}\n`);
    },
  );

  it('writes the deepest row that a case file may have, and refuses one level more', async () => {
    const folder = newFolder();
    const fits = join(folder, 'fits.yaml');

    await writeCases(fits, [{ id: 'a', input: nested(61) }]);
    const error = await failure(
      writeCases(join(folder, 'deep.yaml'), [{ id: 'a', input: nested(62) }]),
    );

    expect(readYamlCases(fits)[0]?.input).toEqual(nested(61));
    expect(error.message).toBe('writeCases rows: row 1: nested deeper than 64 levels');
    expect(existsSync(join(folder, 'deep.yaml'))).toBe(false);
  });

  it('names the parser that is missing, and leaves no file', async () => {
    // A fresh module graph is required to simulate an absent optional peer.
    vi.resetModules();
    vi.doMock('../src/parser.cjs', () => ({
      requireFromModule: (name: string) => {
        throw Object.assign(new Error(`Cannot find module '${name}'`), {
          code: 'MODULE_NOT_FOUND',
        });
      },
    }));
    const { writeCases: writeWithoutParser } = await import('../src/write.js');
    const path = join(newFolder(), 'draft.yaml');

    const error = await failure(writeWithoutParser(path, [{ id: 'a', input: 'x' }]));

    expect(error.message).toBe(
      'writeCases: optional peer "yaml" is required; install it with npm i yaml',
    );
    expect(existsSync(path)).toBe(false);
  });

  it('survives a property test of text, numbers, arrays and objects', async () => {
    const special = fc.constantFrom(
      '\n',
      '\r',
      '\t',
      '"',
      "'",
      '\\',
      ':',
      '#',
      ' ',
      '-',
      '.',
      '0',
      '\u00e9',
      '\u{1F600}',
      '\u2028',
      '\u0085',
      '\ufeff',
      '\u0001',
      '\u007f',
    );
    const text = fc
      .array(fc.oneof(special, fc.string({ unit: 'grapheme', maxLength: 3 })), { maxLength: 8 })
      .map((parts) => parts.join(''));
    const key = text.filter((name) => name !== '__proto__');
    const value = fc.letrec((tie) => ({
      leaf: fc.oneof(
        text,
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        fc.integer(),
        fc.boolean(),
        fc.constant(null),
      ),
      node: fc.oneof(
        { depthSize: 'small', maxDepth: 4 },
        tie('leaf'),
        fc.array(tie('node'), { maxLength: 4 }),
        fc.dictionary(key, tie('node'), { maxKeys: 4 }),
      ),
    })).node;
    const folder = newFolder();
    let count = 0;

    propertyWork = fc.assert(
      fc.asyncProperty(value, value, async (input, expected) => {
        const path = join(folder, `property-${count++}.yaml`);
        const row = { id: 'a', input, expected: expected ?? undefined };
        await writeCases(path, [row]);
        const [read] = readYamlCases(path);
        return (
          canonicalJson(read?.input) === canonicalJson(input) &&
          canonicalJson(read?.expected ?? null) === canonicalJson(expected ?? null)
        );
      }),
      { seed: 20261109, numRuns: 150 },
    );
    await propertyWork;
  });
});

describe('YAML with the oldest supported parser', { timeout: 300_000 }, () => {
  let writeWithOldest: typeof writeCases;
  let readWithOldest: typeof readYamlCases;

  beforeAll(async () => {
    // Redirect only the peer lookup. The modules still load and use the real parser.
    vi.resetModules();
    vi.doMock('../src/parser.cjs', () => ({
      requireFromModule: (name: string) => requireFromTest(name === 'yaml' ? 'yaml-min' : name),
    }));
    try {
      ({ writeCases: writeWithOldest } = await import('../src/write.js'));
      ({ readYamlCases: readWithOldest } = await import('../src/yaml.js'));
    } finally {
      vi.doMock('../src/parser.cjs', () => ({ requireFromModule: requireFromTest }));
      vi.resetModules();
    }
  }, 300_000);

  it('is yaml 2.8.3', () => {
    const manifest = JSON.parse(
      readFileSync(join(requireFromTest.resolve('yaml-min/package.json')), 'utf8'),
    ) as { version: string };
    expect(manifest.version).toBe('2.8.3');
  });

  it('writes what the oldest reader reads back', async () => {
    const path = join(newFolder(), 'draft.yaml');
    const input = [
      '2001-12-14',
      'line\none',
      'yes',
      '\ufeff',
      '',
      { 'a: b': ['1e3', 2 ** 60, 1.5] },
    ];

    await writeWithOldest(path, [{ id: 'a', input, expected: '010' }]);

    expect(readWithOldest(path)).toEqual([{ id: 'a', input, expected: '010' }]);
  });
});
