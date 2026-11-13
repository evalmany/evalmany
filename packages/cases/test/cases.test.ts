import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EvalCase } from '@trialkit/core';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readTomlCases } from '../src/toml.js';
import { readYamlCases } from '../src/yaml.js';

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

describe('YAML and TOML case-file corpus', () => {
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
      const { readYamlCases: readMissingYamlCases } = await import('../src/yaml.js');
      const { readTomlCases: readMissingTomlCases } = await import('../src/toml.js');
      const yamlError = errorFrom(() => readMissingYamlCases(join(folder, 'valid.yaml')));
      expect(yamlError).toBeInstanceOf(Error);
      expect((yamlError as Error).message).toBe(
        'readYamlCases: optional peer "yaml" is required; install it with npm i yaml',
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

describe('YAML and TOML case-file corpus with minimum parsers', () => {
  let readMinimumYaml: typeof readYamlCases;
  let readMinimumToml: typeof readTomlCases;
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
      ({ readYamlCases: readMinimumYaml } = await import('../src/yaml.js'));
      ({ readTomlCases: readMinimumToml } = await import('../src/toml.js'));
    } finally {
      vi.doMock('../src/parser.cjs', () => ({ requireFromModule: requireFromTest }));
      vi.resetModules();
    }
  });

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
});
