import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EvalCase } from '@trialkit/core';
import { describe, expect, it, vi } from 'vitest';
import { readTomlCases } from '../src/toml.js';
import { readYamlCases } from '../src/yaml.js';

// The public helper is source-only until the workspace package build runs.
vi.mock('@trialkit/core/node', () => import('../../core/src/node/index.js'));
const folder = fileURLToPath(new URL('../../../spec/fixtures/read-case-files/', import.meta.url));
const packageFolder = fileURLToPath(new URL('../', import.meta.url));

interface Fixture {
  cases?: EvalCase<unknown, unknown>[];
  error?: { line: number; reason: string };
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

describe('YAML and TOML case-file corpus', () => {
  it('covers every case file in the corpus', () => {
    const names = readdirSync(folder).filter((name) => /\.(yaml|toml)$/.test(name));
    expect(names.sort()).toEqual(Object.keys(fixtures.files).sort());
  });

  for (const [name, fixture] of Object.entries(fixtures.files)) {
    it(name, () => {
      const file = join(folder, name);
      const reader = name.endsWith('.yaml') ? readYamlCases : readTomlCases;
      if (fixture.error !== undefined) {
        const error = errorFrom(() => inDirectory(packageFolder, () => reader(file)));
        expect(error).toBeInstanceOf(TypeError);
        expect((error as Error).message).toBe(
          `${file}:${fixture.error?.line}: ${fixture.error?.reason.replaceAll('{file}', file)}`,
        );
      } else {
        const cases = inDirectory(packageFolder, () => reader(file));
        expect(JSON.parse(JSON.stringify(cases))).toEqual(fixture.cases);
      }
    });
  }

  it('names each missing optional parser and its install command', async () => {
    // A fresh module graph is required to simulate an absent optional peer.
    vi.resetModules();
    vi.doMock('node:module', () => ({
      createRequire: () => (name: string) => {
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
      vi.doUnmock('node:module');
      vi.resetModules();
    }
  });
});
