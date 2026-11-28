import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EvalCase } from '@trialkit/core';
import { beforeAll, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { readTomlCases } from '../src/toml.js';
import { readYamlCases, readYamlMapping } from '../src/yaml.js';
import { tempFolder } from './helpers.js';

// Vitest does not transform .cts. Built-entry tests exercise the real CJS resolver.
vi.mock('../src/parser.cjs', async () => {
  const runtime = await vi.importActual<{ createRequire: typeof createRequire }>('node:module');
  return { requireFromModule: runtime.createRequire(import.meta.url) };
});

const folder = fileURLToPath(new URL('../../../spec/fixtures/read-case-files/', import.meta.url));
const packageFolder = fileURLToPath(new URL('../', import.meta.url));
const requireFromTest = createRequire(import.meta.url);

interface Fixture {
  cases?: EvalCase<unknown, unknown>[];
  error?: { line?: number; row?: number; reason: string };
}

const fixtures = JSON.parse(readFileSync(join(folder, 'expected.json'), 'utf8')) as {
  files: Record<string, Fixture>;
};

const unreadable = JSON.parse(readFileSync(join(folder, 'errors.json'), 'utf8')) as {
  message: string;
  rows: { reader: 'yaml' | 'mapping' | 'toml'; suffix: string; entry: 'missing' | 'directory' }[];
};

function inDirectory<T>(directory: string, action: () => T): T {
  const previous = process.cwd();
  process.chdir(directory);
  try {
    return action();
  } finally {
    process.chdir(previous);
  }
}

function errorFrom(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('expected the reader to throw');
}

/** Where the message starts: a line, a row of a source without lines, or the file alone. */
function place(file: string, { line, row }: { line?: number; row?: number }): string {
  if (line !== undefined) return `${file}:${line}`;
  return row === undefined ? file : `${file}: row ${row}`;
}

function checkFixture(
  name: string,
  fixture: Fixture,
  reader: (path: string) => EvalCase<unknown, unknown>[],
): void {
  const file = join(folder, name);
  if (fixture.error !== undefined) {
    const error = errorFrom(() => inDirectory(packageFolder, () => reader(file)));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(
      `${place(file, fixture.error)}: ${fixture.error.reason.replaceAll('{file}', file)}`,
    );
  } else {
    const cases = inDirectory(packageFolder, () => reader(file));
    expect(JSON.parse(JSON.stringify(cases))).toEqual(fixture.cases);
  }
}

/**
 * The case reader refuses a file for its YAML or for its cases. The mapping reader has the same
 * YAML rules and no case rules: it refuses the first kind with the same message, and reads the
 * second kind as a mapping.
 */
const CASE_RULE = /\bcases\b|dataset|unknown key/;

/** The reason that the mapping reader must give for a file of the corpus, or `undefined` to read it. */
function mappingReason(name: string, error: Fixture['error']): string | undefined {
  if (name === 'not-a-mapping.yaml') return 'the document must be a mapping';
  return error === undefined || CASE_RULE.test(error.reason) ? undefined : error.reason;
}

function checkMappingFixture(
  name: string,
  { cases, error }: Fixture,
  reader: (path: string) => Record<string, unknown>,
): void {
  const file = join(folder, name);
  const reason = mappingReason(name, error);
  if (error !== undefined && reason !== undefined) {
    const thrown = errorFrom(() => inDirectory(packageFolder, () => reader(file)));
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe(`${place(file, error)}: ${reason}`);
    return;
  }
  const mapping = inDirectory(packageFolder, () => reader(file));
  if (cases !== undefined) {
    const rows = mapping['cases'] as { id: string }[];
    expect(rows.map(({ id }) => id)).toEqual(cases.map(({ id }) => id));
  }
}

// Fresh parser imports and filesystem reads have a hang guard, not a speed requirement.
describe('YAML and TOML case-file corpus', { timeout: 300_000 }, () => {
  it('types case-file inputs and expected values at the read boundary', () => {
    interface Ticket {
      subject: string;
    }
    expectTypeOf(readYamlCases<Ticket, string>(join(folder, 'valid.yaml'))).toEqualTypeOf<
      EvalCase<Ticket, string>[]
    >();
    expectTypeOf(readTomlCases<Ticket, string>(join(folder, 'valid.toml'))).toEqualTypeOf<
      EvalCase<Ticket, string>[]
    >();
  });

  it.each(unreadable.rows)('$reader retains the cause of an unreadable $entry', (row) => {
    const directory = tempFolder('trialkit-case-error-');
    const file = join(directory, `entry${row.suffix}`);
    if (row.entry === 'directory') mkdirSync(file);
    const readers = { yaml: readYamlCases, mapping: readYamlMapping, toml: readTomlCases };
    const error = errorFrom(() => readers[row.reader](file));
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(unreadable.message.replace('{file}', file));
    expect((error as Error).cause).toBeDefined();
  });

  it('covers every case file in the corpus', () => {
    const names = readdirSync(folder).filter((name) => /\.(yaml|toml)$/.test(name));
    expect(names.sort()).toEqual(Object.keys(fixtures.files).sort());
  });

  for (const [name, fixture] of Object.entries(fixtures.files)) {
    it(name, () => {
      const reader = name.endsWith('.yaml') ? readYamlCases : readTomlCases;
      checkFixture(name, fixture, reader);
    });
  }

  for (const [name, fixture] of Object.entries(fixtures.files)) {
    if (name.endsWith('.yaml')) {
      it(`${name} through readYamlMapping`, () => {
        checkMappingFixture(name, fixture, readYamlMapping);
      });
    }
  }

  it('names each missing optional parser and its install command', async () => {
    // A fresh module graph is required to simulate an absent optional peer.
    vi.resetModules();
    vi.doMock('../src/parser.cjs', () => ({
      requireFromModule: (name: string) => {
        const error = Object.assign(new Error(`Cannot find module '${name}'`), {
          code: 'MODULE_NOT_FOUND',
        });
        throw error;
      },
    }));
    try {
      const { readYamlCases: readMissingYamlCases, readYamlMapping: readMissingMapping } =
        await import('../src/yaml.js');
      const { readTomlCases: readMissingTomlCases } = await import('../src/toml.js');
      const yamlError = errorFrom(() => readMissingYamlCases(join(folder, 'valid.yaml')));
      expect(yamlError).toBeInstanceOf(Error);
      expect((yamlError as Error).message).toBe(
        'readYamlCases: optional peer "yaml" is required; install it with npm i yaml',
      );

      const mappingError = errorFrom(() => readMissingMapping(join(folder, 'valid.yaml')));
      expect(mappingError).toBeInstanceOf(Error);
      expect((mappingError as Error).message).toBe(
        'readYamlMapping: optional peer "yaml" is required; install it with npm i yaml',
      );

      const tomlError = errorFrom(() => readMissingTomlCases(join(folder, 'valid.toml')));
      expect(tomlError).toBeInstanceOf(Error);
      expect((tomlError as Error).message).toBe(
        'readTomlCases: optional peer "smol-toml" is required; install it with npm i smol-toml',
      );
    } finally {
      vi.doMock('../src/parser.cjs', () => ({ requireFromModule: requireFromTest }));
      vi.resetModules();
    }
  });
});

describe('readYamlMapping', { timeout: 300_000 }, () => {
  const write = (name: string, text: string): string => {
    const file = join(tempFolder('trialkit-mapping-'), name);
    writeFileSync(file, text);
    return file;
  };

  it('returns the mapping as plain data, with block scalars, lists and nested mappings', () => {
    const file = write(
      'template.yaml',
      [
        'id: custom',
        'version: "1"',
        'system: |',
        '  First line.',
        '  Second line.',
        'user: >-',
        '  Folded',
        '  text.',
        'closing: |-',
        '  Kept as written.',
        '',
        '  After a blank line.',
        'evidence: [request, answer]',
        'choices:',
        '  good: 1',
        '  bad: 0',
        'nothing: null',
        '',
      ].join('\n'),
    );
    const mapping = readYamlMapping(file);
    expect(mapping).toEqual({
      id: 'custom',
      version: '1',
      system: 'First line.\nSecond line.\n',
      user: 'Folded text.',
      closing: 'Kept as written.\n\nAfter a blank line.',
      evidence: ['request', 'answer'],
      choices: { good: 1, bad: 0 },
      nothing: null,
    });
    // Core's `isPlainObject`, which `loadTemplate` uses, takes only an object of this kind.
    expect(Object.getPrototypeOf(mapping)).toBe(Object.prototype);
  });

  it.each([
    ['a sequence', '- a\n- b\n'],
    ['a scalar', 'text\n'],
    ['an empty file', ''],
    ['a file of comments', '# nothing here\n'],
  ])('refuses a root that is %s, at line 1', (_name, text) => {
    const file = write('root.yaml', text);
    const error = errorFrom(() => readYamlMapping(file));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(`${file}:1: the document must be a mapping`);
  });

  it('names its own function when the path is not a file name', () => {
    expect(() => readYamlMapping('')).toThrow(
      'readYamlMapping: path must be a non-empty string, got ""',
    );
  });
});

describe('YAML and TOML case-file corpus with minimum parsers', { timeout: 300_000 }, () => {
  let readMinimumYaml: typeof readYamlCases;
  let readMinimumToml: typeof readTomlCases;
  let readMinimumMapping: typeof readYamlMapping;
  const loaded: string[] = [];

  beforeAll(async () => {
    // Redirect only the peer lookup. The readers still load and use the real parser modules.
    const aliases: Record<string, string> = { yaml: 'yaml-min', 'smol-toml': 'smol-toml-min' };
    vi.resetModules();
    vi.doMock('../src/parser.cjs', () => ({
      requireFromModule: (name: string) => {
        const parser = aliases[name] ?? name;
        loaded.push(parser);
        return requireFromTest(parser);
      },
    }));
    try {
      // A fresh import captures the mocked peer resolver, unlike the static imports above.
      ({ readYamlCases: readMinimumYaml, readYamlMapping: readMinimumMapping } = await import(
        '../src/yaml.js'
      ));
      ({ readTomlCases: readMinimumToml } = await import('../src/toml.js'));
    } finally {
      vi.doMock('../src/parser.cjs', () => ({ requireFromModule: requireFromTest }));
      vi.resetModules();
    }
  }, 300_000);

  it('uses the supported floor of each parser', () => {
    for (const [name, version] of [
      ['yaml-min', '2.8.3'],
      ['smol-toml-min', '1.9.0'],
    ] as const) {
      const manifest = JSON.parse(
        readFileSync(join(packageFolder, 'node_modules', name, 'package.json'), 'utf8'),
      ) as { version: string };
      expect(manifest.version).toBe(version);
    }
  });

  for (const [name, fixture] of Object.entries(fixtures.files)) {
    it(name, () => {
      const yaml = name.endsWith('.yaml');
      const reader = yaml ? readMinimumYaml : readMinimumToml;
      loaded.length = 0;
      checkFixture(name, fixture, reader);
      expect(loaded).toEqual([yaml ? 'yaml-min' : 'smol-toml-min']);
    });
  }

  for (const [name, fixture] of Object.entries(fixtures.files)) {
    if (name.endsWith('.yaml')) {
      it(`${name} through readYamlMapping`, () => {
        loaded.length = 0;
        checkMappingFixture(name, fixture, readMinimumMapping);
        expect(loaded).toEqual(['yaml-min']);
      });
    }
  }
});
