import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { missingPaths, workspaceAliases } from '../typecheck-paths.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

const scratch = scratchFolders();

/** A repository with one package that imports `imports` and maps `paths`. */
function repo({ imports, paths, name = '@trialkit/thing', parent = '' }) {
  const root = join(scratch('typecheck-paths-'), parent, 'repo');
  const dir = join(root, 'packages', 'thing');
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(root, 'examples'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }));
  const config = `{\n  // a comment, as tsconfig files may have\n  "compilerOptions": { "paths": ${JSON.stringify(paths)} }\n}\n`;
  writeFileSync(join(dir, 'tsconfig.json'), config);
  const source = imports.map((id, i) => `import { a${i} } from '${id}';`).join('\n');
  writeFileSync(join(dir, 'src', 'index.ts'), source);
  return root;
}

describe('typecheck paths', () => {
  it('names each imported workspace module that has no path', () => {
    const root = repo({
      imports: ['@trialkit/core', '@trialkit/core/util'],
      paths: { '@trialkit/core': ['../core/src/index.ts'] },
    });
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core/util',
    ]);
  });

  it('scans import equals and skips comments instead of treating them as source', () => {
    const root = repo({ imports: [], paths: {} });
    writeFileSync(
      join(root, 'packages', 'thing', 'src', 'probe.cts'),
      "// import fake from '@trialkit/prose';\nimport kit = require('@trialkit/core');\n",
    );
    writeFileSync(
      join(root, 'packages', 'thing', 'src', 'probe.ts'),
      "import { judge } from /* the pinned shape */ '@trialkit/judge';\n",
    );
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core',
      'packages/thing/tsconfig.json: no path for @trialkit/judge',
    ]);
  });

  it('finds a dynamic workspace import after a regex containing backticks', () => {
    const root = repo({ imports: [], paths: {} });
    writeFileSync(
      join(root, 'packages', 'thing', 'src', 'fences.ts'),
      "const fence = /```/;\nexport const load = () => import('@trialkit/core');\n",
    );
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core',
    ]);
  });

  it('requires paths for module augmentations and literal module.require calls', () => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing/src'), {
      'ambient.d.ts': "declare module '@trialkit/ambient';\n",
      'augmentation.d.ts': "export {};\ndeclare module '@trialkit/core' {}\n",
      'loader.cts': "export const load = () => module.require('@trialkit/judge');\n",
    });
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core',
      'packages/thing/tsconfig.json: no path for @trialkit/judge',
    ]);
  });

  it('does not require a path for a callback parameter named require', () => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing/src'), {
      'callback.ts': [
        'export function hasPackage(require: (name: string) => boolean) {',
        "  return require('@trialkit/core');",
        '}',
        "export const lookup = (require: (name: string) => boolean) => require('@trialkit/judge');",
      ].join('\n'),
    });
    expect(missingPaths(root)).toEqual([]);
  });

  it('finds an inline load and one through a const with any name', () => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing/src'), {
      'direct.mts': [
        "import { createRequire } from 'node:module';",
        "import { createRequire as makeRequire } from 'module';",
        "createRequire(import.meta.url)('@trialkit/core');",
        'const load = makeRequire(import.meta.url);',
        "load('@trialkit/judge');",
      ].join('\n'),
    });
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core',
      'packages/thing/tsconfig.json: no path for @trialkit/judge',
    ]);
  });

  it('does not follow copies, reassigned bindings, or returned loaders', () => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing/src'), {
      'indirect.mts': [
        "import { createRequire } from 'node:module';",
        'const copiedFactory = createRequire;',
        "copiedFactory(import.meta.url)('@trialkit/copied-factory');",
        'const load = createRequire(import.meta.url);',
        'const copiedLoader = load;',
        "copiedLoader('@trialkit/copied-loader');",
        'let require = createRequire(import.meta.url);',
        "require('@trialkit/mutable-loader');",
        'require = (id) => id;',
        "require('@trialkit/reassigned-loader');",
        'const identity = (value) => value;',
        "identity(load)('@trialkit/passed-loader');",
        "identity(createRequire)(import.meta.url)('@trialkit/passed-factory');",
      ].join('\n'),
    });
    expect(missingPaths(root)).toEqual([]);
  });

  it('does not mistake a local function or property for a Node factory', () => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing/src'), {
      'local.mts': [
        'function createRequire() { return (id) => id; }',
        'const require = createRequire();',
        "require('@trialkit/local-factory');",
        "createRequire()('@trialkit/local-inline');",
        '{',
        '  const nodeModule = { createRequire };',
        '  const require = nodeModule.createRequire();',
        "  require('@trialkit/local-object');",
        '}',
        "{ function require(id) { return id; } require('@trialkit/local-require'); }",
      ].join('\n'),
      'foreign.mts': [
        "import { createRequire } from './local-factory.mjs';",
        'const require = createRequire();',
        "require('@trialkit/foreign-factory');",
      ].join('\n'),
      'shadowed.cts': [
        'function load(require) {',
        "  const { createRequire } = require('node:module');",
        "  return createRequire(__filename)('@trialkit/shadowed-factory');",
        '}',
      ].join('\n'),
    });
    expect(missingPaths(root)).toEqual([]);
  });

  it('does not follow cyclic factory bindings', () => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing/src'), {
      'cycle.mts': [
        'var factory = factory;',
        'factory ??= () => () => 1;',
        'const callback = factory();',
        "export const value = callback('@trialkit/core');",
      ].join('\n'),
    });
    expect(missingPaths(root)).toEqual([]);
  });

  it.each([
    ['namespace.mts', "import * as m from 'node:module';", 'm.createRequire(import.meta.url)'],
    ['default.mts', "import m from 'node:module';", 'm.createRequire(import.meta.url)'],
    ['import-equals.cts', "import m = require('node:module');", 'm.createRequire(__filename)'],
    ['commonjs.cts', "const m = require('node:module');", 'm.createRequire(__filename)'],
    [
      'destructured.cts',
      "const { createRequire: create } = require('module');",
      'create(__filename)',
    ],
    ['export.cts', "const create = require('module').createRequire;", 'create(__filename)'],
  ])('requires a path for a createRequire load in %s', (file, binding, factoryCall) => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing/src'), {
      [file]: [
        binding,
        'function load() {',
        `  const require = ${factoryCall};`,
        "  return require('@trialkit/core');",
        '}',
      ].join('\n'),
    });
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core',
    ]);
  });

  it('still requires a path for a CommonJS require and for createRequire', () => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing/src'), {
      'cjs.cts': "require('@trialkit/core');\n",
      'created.ts': [
        "import { createRequire } from 'node:module';",
        'const require = createRequire(import.meta.url);',
        "export const loaded = require('@trialkit/judge');",
      ].join('\n'),
    });
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core',
      'packages/thing/tsconfig.json: no path for @trialkit/judge',
    ]);
  });

  it('requires a path when a declaration only describes the CommonJS module binding', () => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing/src'), {
      'loader.cts': [
        'declare const module: { require(name: string): unknown };',
        "export const load = () => module.require('@trialkit/core');",
        "export const local = (module: { require(name: string): unknown }) => module.require('@trialkit/judge');",
      ].join('\n'),
    });
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core',
    ]);
  });

  it('does not require paths for locally supplied ambient exports', () => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing/src'), {
      'shim.d.ts': "declare module '@trialkit/shim' { export interface Example {} }\n",
      'loader.cts': [
        'export declare const module: { require(name: string): unknown };',
        'exports.module = { require: (name: string) => name };',
        "export const load = () => module.require('@trialkit/core');",
      ].join('\n'),
    });
    expect(missingPaths(root)).toEqual([]);
  });

  it('requires paths for implicit NodeNext module augmentations, not ambient scripts', () => {
    const root = repo({ imports: [], paths: {} });
    writeFiles(join(root, 'packages/thing'), {
      'package.json': JSON.stringify({ name: '@trialkit/thing', type: 'module' }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { module: 'NodeNext', moduleDetection: 'auto' },
      }),
      'src/ambient.d.ts': "declare module '@trialkit/ambient';\n",
      'src/augmentation.ts': "declare module '@trialkit/core' { interface Example {} }\n",
      'src/cjs/package.json': '{"type":"commonjs"}',
      'src/cjs/ambient.ts': "declare module '@trialkit/cjs-ambient' {}\n",
      'src/cjs/augmentation.mts': "declare module '@trialkit/judge' { interface Example {} }\n",
    });
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core',
      'packages/thing/tsconfig.json: no path for @trialkit/judge',
    ]);
  });

  it.each(['dist', 'node_modules'])('checks a repository below a %s folder', (parent) => {
    const root = repo({ imports: ['@trialkit/core/util'], paths: {}, parent });
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core/util',
    ]);
  });

  it('runs the entrypoint through a junction to the scripts folder', () => {
    const root = repo({ imports: ['@trialkit/core/util'], paths: {} });
    const scripts = join(root, 'linked-scripts');
    symlinkSync(join(import.meta.dirname, '..'), scripts, 'junction');
    const child = spawnSync(process.execPath, [join(scripts, 'typecheck-paths.mjs')], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(1);
    expect(child.stderr).toContain('@trialkit/core/util');
  });

  it('passes when every import is mapped, and ignores the package itself', () => {
    const root = repo({
      imports: ['@trialkit/core/util', '@trialkit/thing/node'],
      paths: { '@trialkit/core/util': ['../core/src/util.ts'] },
    });
    expect(missingPaths(root)).toEqual([]);
  });

  it('reads no file under node_modules or dist', () => {
    const root = repo({ imports: [], paths: {} });
    for (const skipped of ['node_modules', 'dist']) {
      const dir = join(root, 'packages', 'thing', skipped);
      mkdirSync(dir);
      writeFileSync(join(dir, 'x.ts'), "import { a } from '@trialkit/core';");
    }
    expect(missingPaths(root)).toEqual([]);
  });

  it('names a module that a mapped source imports, since tsc checks that source too', () => {
    const root = repo({
      imports: ['@trialkit/lib'],
      paths: { '@trialkit/lib': ['../lib/src/index.ts'] },
    });
    const lib = join(root, 'packages', 'lib');
    mkdirSync(join(lib, 'src'), { recursive: true });
    writeFileSync(join(lib, 'package.json'), JSON.stringify({ name: '@trialkit/lib' }));
    writeFileSync(
      join(lib, 'src', 'index.ts'),
      "import { a } from '@trialkit/core/internal';\nimport { b } from '@trialkit/lib/node';",
    );
    expect(missingPaths(root)).toEqual([
      'packages/thing/tsconfig.json: no path for @trialkit/core/internal',
    ]);
  });

  it('reads no file that the tsconfig excludes', () => {
    const root = repo({ imports: [], paths: {} });
    const dir = join(root, 'packages', 'thing');
    const config = `{ "compilerOptions": { "paths": {} }, "exclude": ["goldens"] }\n`;
    writeFileSync(join(dir, 'tsconfig.json'), config);
    mkdirSync(join(dir, 'goldens'));
    writeFileSync(join(dir, 'goldens', 'x.ts'), "import { a } from '@trialkit/core';");
    expect(missingPaths(root)).toEqual([]);
  });
});

describe('workspace aliases', () => {
  const aliasFor = (aliases, id) => aliases.find(({ find }) => find.test(id));

  it('map each path of a package to the absolute file, and only the module that it names', () => {
    const root = repo({
      imports: [],
      paths: {
        '@trialkit/core': ['../core/src/index.ts'],
        '@trialkit/core/util': ['../core/src/util.ts'],
      },
    });

    const aliases = workspaceAliases(root);

    expect(aliases).toHaveLength(2);
    expect(aliasFor(aliases, '@trialkit/core')?.replacement).toBe(
      join(root, 'packages', 'core', 'src', 'index.ts'),
    );
    expect(aliasFor(aliases, '@trialkit/core/util')?.replacement).toBe(
      join(root, 'packages', 'core', 'src', 'util.ts'),
    );
    // `@trialkit/core/node` is not `@trialkit/core` with a tail: a prefix match would break it.
    expect(aliasFor(aliases, '@trialkit/core/node')).toBeUndefined();
    expect(aliasFor(aliases, 'x@trialkit/core')).toBeUndefined();
  });

  it('refuse a module that two packages map to two files', () => {
    const root = repo({ imports: [], paths: { '@trialkit/core': ['../core/src/index.ts'] } });
    const other = join(root, 'packages', 'other');
    mkdirSync(other);
    writeFileSync(
      join(other, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { paths: { '@trialkit/core': ['../elsewhere.ts'] } } }),
    );

    expect(() => workspaceAliases(root)).toThrow(/^@trialkit\/core maps to .+ and to .+/);
  });
});
