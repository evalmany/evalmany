import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as child from '../child-process.mjs';
import { readPythonProjects } from '../release-version.mjs';
import {
  actionPinProblems,
  attw,
  entryPeerReferences,
  packedFilesProblems,
  pack as packPackage,
  peerRangeProblems,
  pythonRules,
  relativeLinks,
  rules,
  scanImports,
  typecheckWorkspaceProblems,
} from '../verify-packages.mjs';
import { scratchFolders, scratchGit, writeFiles } from './helpers.mjs';

// Each rule of `verify-packages.mjs` gets a package that breaks it. A rule that stops matching
// would otherwise show only when a real violation landed.

const REPOSITORY = 'https://github.com/evalmany/evalmany';
const NODE_FLOOR = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  .engines.node;

const scratch = scratchFolders();

it.each(['', 'working on package exports\n'])(
  'keeps the child timeout with output %j',
  (stdout) => {
    const { dir, pkg } = validPackage();
    const failure = (command) =>
      Object.assign(new Error(`${command} did not finish within 2 s`), {
        command,
        timeoutMs: 2_000,
        code: 'ETIMEDOUT',
        stdout,
        stderr: '',
      });
    const packChild = vi.spyOn(child, 'exec');
    const attwChild = vi.spyOn(child, 'execFile');
    try {
      packChild.mockImplementationOnce(() => {
        throw failure('pnpm pack');
      });
      attwChild.mockImplementationOnce(() => {
        throw failure('node attw');
      });
      const destination = join(dir, 'packs');
      const { problem } = packPackage(dir, pkg, destination);
      const [attwProblem] = attw(pkg, join(destination, 'thing.tgz'));
      expect(problem).toContain('pnpm pack did not finish within 2 s');
      expect(attwProblem).toContain('node attw did not finish within 2 s');
      if (stdout) {
        expect(problem).toContain(stdout.trim());
        expect(attwProblem).toContain(stdout.trim());
      }
    } finally {
      packChild.mockRestore();
      attwChild.mockRestore();
    }
  },
);

describe('workspace typecheck coverage', () => {
  it('requires each package, example and site to declare a typecheck script', () => {
    const root = scratch('workspace-typechecks-');
    const manifest = JSON.stringify({ scripts: { typecheck: 'tsc --noEmit' } });
    writeFiles(root, {
      'packages/a/package.json': manifest,
      'examples/b/package.json': manifest,
      'site/package.json': manifest,
    });
    expect(typecheckWorkspaceProblems(root)).toEqual([]);
    writeFiles(root, { 'examples/b/package.json': JSON.stringify({ scripts: {} }) });
    expect(typecheckWorkspaceProblems(root)).toEqual([
      expect.stringContaining('missing typecheck'),
    ]);
  });
});

/** A package that passes every rule, in a new `packages/thing`. Returns its folder and manifest. */
function validPackage() {
  const root = scratch('verify-packages-');
  const dir = join(root, 'packages', 'thing');
  writeFiles(dir, {
    'README.md': '# @evalmany/thing\n\nSee [the guide](https://example.com/guide).\n',
    'dist/esm/index.js': 'export const a = 1;\n',
    'dist/esm/index.d.ts': 'export declare const a = 1;\n',
    'dist/cjs/index.js': 'exports.a = 1;\n',
    'dist/cjs/index.d.ts': 'export declare const a = 1;\n',
  });
  const pkg = {
    name: '@evalmany/thing',
    version: '0.1.0',
    repository: { type: 'git', url: `git+${REPOSITORY}.git`, directory: 'packages/thing' },
    homepage: 'https://evalmany.com',
    bugs: { url: `${REPOSITORY}/issues` },
    license: 'MIT',
    publishConfig: { access: 'public' },
    keywords: ['evalmany'],
    engines: { node: NODE_FLOOR },
    types: './dist/cjs/index.d.ts',
    exports: {
      '.': {
        import: { types: './dist/esm/index.d.ts', default: './dist/esm/index.js' },
        require: { types: './dist/cjs/index.d.ts', default: './dist/cjs/index.js' },
      },
      './package.json': './package.json',
    },
    peerDependencies: { '@evalmany/core': 'workspace:^' },
  };
  return { dir, pkg };
}

/** The problems that all the rules find in the package. */
function problemsOf(pkg, dir) {
  const scanned = scanImports(dir);
  return rules.flatMap((rule) => rule(pkg, dir, scanned));
}

describe('the package rules', () => {
  it('find nothing in a package that follows the policy', () => {
    const { pkg, dir } = validPackage();

    expect(problemsOf(pkg, dir)).toEqual([]);
  });

  it('requires the combined SPDX expression for scorers only', () => {
    const { pkg, dir } = validPackage();
    const scorers = { ...pkg, name: '@evalmany/scorers' };
    expect(problemsOf({ ...scorers, license: 'MIT AND Unicode-3.0' }, dir)).toEqual([]);
    expect(problemsOf(scorers, dir)).toEqual(['license is "MIT", expected "MIT AND Unicode-3.0"']);
    expect(problemsOf({ ...pkg, license: 'MIT AND Unicode-3.0' }, dir)).toContain(
      'license is "MIT AND Unicode-3.0", expected "MIT"',
    );
  });

  it('requires the dual-use declaration for redteam only', () => {
    const { pkg, dir } = validPackage();
    const redteam = { ...pkg, name: '@evalmany/redteam' };
    const contentPolicy = { class: 'dual-use' };
    expect(problemsOf({ ...redteam, contentPolicy }, dir)).toEqual([]);
    expect(problemsOf(redteam, dir)).toEqual([
      'contentPolicy is undefined, expected {"class":"dual-use"}',
    ]);
    expect(problemsOf({ ...pkg, contentPolicy }, dir)).toEqual([
      'contentPolicy is {"class":"dual-use"}, expected undefined',
    ]);
  });

  it.each([
    ['a dependency', { dependencies: { 'left-pad': '^1.0.0' } }, 'dependency left-pad'],
    [
      'an optional dependency',
      { optionalDependencies: { fsevents: '^2.0.0' } },
      'optional dependency fsevents',
    ],
    ['bundled dependencies', { bundleDependencies: true }, 'has bundleDependencies'],
    ['an install script', { scripts: { postinstall: 'node x.js' } }, 'has a "postinstall" script'],
    ['no engines', { engines: undefined }, 'has no engines.node'],
    ['another Node.js floor', { engines: { node: '>=20' } }, 'engines.node is'],
    [
      'a repository of another place',
      { repository: { type: 'git', url: 'git+https://example.com/x.git', directory: 'x' } },
      'repository is',
    ],
    [
      'a public access that is missing',
      { publishConfig: {} },
      'publishConfig.access is not "public"',
    ],
    ['no keyword evalmany', { keywords: ['eval'] }, 'keywords do not include "evalmany"'],
    ['no license', { license: undefined }, 'license is undefined, expected "MIT"'],
    ['another license', { license: 'ISC' }, 'license is "ISC", expected "MIT"'],
    [
      'an entry without a require condition',
      {
        exports: {
          '.': { import: { types: './dist/esm/index.d.ts', default: './dist/esm/index.js' } },
        },
      },
      'exports .: write import and require',
    ],
    [
      'an entry whose file is missing',
      {
        exports: {
          '.': {
            import: { types: './dist/esm/index.d.ts', default: './dist/esm/index.js' },
            require: { types: './dist/cjs/missing.d.ts', default: './dist/cjs/index.js' },
          },
        },
        types: './dist/cjs/missing.d.ts',
      },
      'exports .: ./dist/cjs/missing.d.ts is missing',
    ],
    ['a root types that is not the require types', { types: './dist/esm/index.d.ts' }, 'types is'],
    [
      'a subpath that typesVersions does not map',
      {
        exports: {
          '.': {
            import: { types: './dist/esm/index.d.ts', default: './dist/esm/index.js' },
            require: { types: './dist/cjs/index.d.ts', default: './dist/cjs/index.js' },
          },
          './util': {
            import: { types: './dist/esm/index.d.ts', default: './dist/esm/index.js' },
            require: { types: './dist/cjs/index.d.ts', default: './dist/cjs/index.js' },
          },
        },
      },
      'typesVersions["*"]["util"] is undefined',
    ],
    [
      'a typesVersions entry that no export has',
      { typesVersions: { '*': { gone: ['./dist/cjs/index.d.ts'] } } },
      'typesVersions["*"]["gone"] has no entry in exports',
    ],
  ])('find %s', (_name, change, expected) => {
    const { pkg, dir } = validPackage();

    const problems = problemsOf({ ...pkg, ...change }, dir);

    expect(
      problems.some((problem) => problem.includes(expected)),
      problems.join('\n'),
    ).toBe(true);
  });

  it('find a README that is missing, and a link in it that npm cannot follow', () => {
    const { pkg, dir } = validPackage();
    writeFiles(dir, {
      'README.md': '# @evalmany/thing\n\nSee [the design](../../docs/design.md).\n',
    });

    expect(problemsOf(pkg, dir)).toEqual([
      'README.md: link ../../docs/design.md is relative; write the https:// address',
    ]);

    rmSync(join(dir, 'README.md'));
    expect(problemsOf(pkg, dir)).toEqual(['README.md: missing']);
  });

  it.each([
    ['esm/index.js', "import 'left-pad';\nexport const a = 1;\n"],
    ['cjs/index.js', "exports.load = () => module.require('left-pad');\n"],
    [
      'cjs/index.js',
      [
        "const nodeModule = require('node:module');",
        'exports.load = () => {',
        '  const load = nodeModule.createRequire(__filename);',
        "  return load('left-pad');",
        '};',
      ].join('\n'),
    ],
    [
      'cjs/index.js',
      "exports.load = () => require('module').createRequire(__filename)('left-pad');\n",
    ],
    [
      'esm/index.js',
      [
        "import { createRequire as create } from 'node:module';",
        "export const load = () => create(import.meta.url)('left-pad');",
      ].join('\n'),
    ],
  ])('rejects an undeclared peer reference in %s', (file, source) => {
    const { pkg, dir } = validPackage();
    writeFiles(dir, { [`dist/${file}`]: source });

    expect(problemsOf(pkg, dir)).toEqual([
      `dist imports left-pad, which is not a peer (in ${file})`,
    ]);
  });

  it('does not count a callback from a local createRequire factory as a peer', () => {
    const { pkg, dir } = validPackage();
    writeFiles(dir, {
      'dist/cjs/index.js': [
        'function createRequire() { return (name) => name; }',
        'exports.lookup = () => {',
        '  const require = createRequire();',
        "  return require('not-a-peer');",
        '};',
      ].join('\n'),
    });

    expect(problemsOf(pkg, dir)).toEqual([]);
  });

  it('counts CommonJS lookups but not calls on locally shadowed module objects', () => {
    const { pkg, dir } = validPackage();
    writeFiles(dir, {
      'dist/cjs/index.js': [
        "module.exports = () => module.require('real-peer');",
        "exports.resolve = () => require.resolve('resolved-peer/part');",
        "exports.fromParam = (module) => module.require('from-param');",
        "exports.fromBinding = ({ module }) => module.require('from-binding');",
        "{ const module = {}; module.require('from-block'); }",
      ].join('\n'),
      'dist/esm/index.mjs': "export const color = (module) => module.require('color');\n",
    });
    expect(problemsOf(pkg, dir)).toEqual([
      'dist imports real-peer, which is not a peer (in cjs/index.js)',
      'dist imports resolved-peer, which is not a peer (in cjs/index.js)',
    ]);
  });

  it.each([
    ['type import', "import type { Foo } from 'vitest';\nexport type A = Foo;\n"],
    ['module augmentation', "export {};\ndeclare module 'vitest' { interface Matchers {} }\n"],
    [
      'nested ambient augmentation',
      "declare module 'host' { module 'vitest' { interface Matchers {} } }\n",
    ],
  ])('rejects a %s of a peer in a declaration file', (_kind, source) => {
    const { pkg, dir } = validPackage();
    writeFiles(dir, { 'dist/esm/index.d.ts': source });

    const problems = problemsOf(
      { ...pkg, peerDependencies: { ...pkg.peerDependencies, vitest: '^5.0.0' } },
      dir,
    );

    expect(problems).toEqual(['esm/index.d.ts imports vitest']);
  });

  it('does not count a standalone ambient module as a peer reference', () => {
    const { pkg, dir } = validPackage();
    writeFiles(dir, {
      'dist/esm/index.d.ts': "declare module 'vitest' { export interface Matchers {} }\n",
    });
    expect(problemsOf(pkg, dir)).toEqual([]);
  });

  it.each([
    [
      'a built-in module',
      // `typeof performance` makes the compiler write this, when `@types/node` is installed.
      'export declare const clock: import("perf_hooks").Performance;\n',
      'perf_hooks',
    ],
    ['a built-in augmentation', "export {};\ndeclare module 'node:fs' {}\n", 'node:fs'],
    ['a NodeJS type', 'export declare const timer: NodeJS.Timeout;\n', 'NodeJS.Timeout'],
    [
      'a NodeJS type after a URL on the same line',
      'export declare const url: "http://example.com"; export declare const timer: NodeJS.Timeout;\n',
      'NodeJS.Timeout',
    ],
    [
      'a NodeJS base type',
      'export interface Emitter extends NodeJS.EventEmitter {}\n',
      'NodeJS.EventEmitter',
    ],
    [
      'a reference to the types of Node.js',
      '/// <reference types="node" />\nexport declare const a = 1;\n',
      '@types/node',
    ],
  ])(
    'find a declaration file of a runtime-neutral package that names %s',
    (_kind, source, named) => {
      const { pkg, dir } = validPackage();
      writeFiles(dir, {
        'dist/esm/index.d.ts': source,
        'dist/esm/node/index.d.ts':
          "import type { FileHandle } from 'node:fs/promises';\nexport type F = FileHandle;\n",
      });
      const refers = (problems) =>
        problems.filter((problem) => problem.includes('refers to Node.js'));

      // Another package may name a Node.js type, and so may a `node/` folder of a neutral one.
      expect(refers(problemsOf(pkg, dir))).toEqual([]);
      expect(refers(problemsOf({ ...pkg, name: '@evalmany/scorers' }, dir))).toEqual([
        `esm/index.d.ts refers to Node.js (${named}): give that member a type of its own`,
      ]);
    },
  );

  it('applies the Node.js type rule to every package in the Biome neutral override', () => {
    const config = JSON.parse(readFileSync(new URL('../../biome.json', import.meta.url), 'utf8'));
    const override = config.overrides.find(
      (entry) => entry.linter?.rules?.correctness?.noNodejsModules === 'error',
    );
    const names = /\{([^}]+)\}/.exec(override.includes[0])[1].split(',');
    expect(names.length).toBeGreaterThan(0);
    const { pkg, dir } = validPackage();
    writeFiles(dir, { 'dist/esm/index.d.ts': 'export declare const timer: NodeJS.Timeout;\n' });
    for (const name of names) {
      const problems = problemsOf({ ...pkg, name: `@evalmany/${name}` }, dir);
      expect(
        problems.some((problem) => problem.includes('refers to Node.js')),
        name,
      ).toBe(true);
    }
  });

  it('does not find the text NodeJS.Timeout in a comment or a string literal', () => {
    const { pkg, dir } = validPackage();
    writeFiles(dir, {
      'dist/esm/index.d.ts': [
        '/** The timer is a NodeJS.Timeout in Node.js. */',
        'export declare const a: "NodeJS.Timeout"; // NodeJS.Timeout',
        '',
      ].join('\n'),
    });

    const scorers = { ...pkg, name: '@evalmany/scorers', license: 'MIT AND Unicode-3.0' };
    expect(problemsOf(scorers, dir)).toEqual([]);
  });

  it('find a case generation package without its dual subpath', () => {
    const { pkg, dir } = validPackage();

    expect(problemsOf({ ...pkg, name: '@evalmany/judge' }, dir)).toContain(
      '@evalmany/judge must expose ./generate with ESM and CommonJS types and code',
    );
  });

  it('requires the Anthropic dual subpath', () => {
    const { pkg, dir } = validPackage();
    expect(problemsOf({ ...pkg, name: '@evalmany/judge' }, dir)).toContain(
      '@evalmany/judge must expose ./anthropic with ESM and CommonJS types and code',
    );
  });

  it('requires the TypeSafe dual subpath', () => {
    const { pkg, dir } = validPackage();
    expect(problemsOf({ ...pkg, name: '@evalmany/judge' }, dir)).toContain(
      '@evalmany/judge must expose ./typesafe with ESM and CommonJS types and code',
    );
  });

  it('requires the trace dual subpath', () => {
    const { pkg, dir } = validPackage();
    expect(problemsOf({ ...pkg, name: '@evalmany/cases' }, dir)).toContain(
      '@evalmany/cases must expose ./traces with ESM and CommonJS types and code',
    );
  });
});

describe('the peer ranges', () => {
  const problem = (range) =>
    peerRangeProblems({ version: '0.1.0', peerDependencies: { thing: range } });

  it.each([
    '^1.0.0',
    '^4.1.12 || ^5.0.3',
    '^4.55.0 || ^5.0.0 || ^6.0.0 || ^7.0.0',
    '>=1 <3',
    '>=1 <3 || >=4 <5',
    '~1.2.3',
    '1.x',
    '0.x',
    '=0.x',
    '= 0.0',
    '0.x <0.8',
    '<0.8 0.x',
    '<= 0.8 >= 0',
    '>=0 <1',
    '^0',
    'v0.x',
    '0+build',
    '0 - 5',
    '0.0.0 - 0.8',
    '1.2 - 3.4',
    '>=0.91.1 <1.0.0 || ^1.0.0',
    'workspace:^',
  ])('accept %s', (range) => {
    expect(problem(range)).toEqual([]);
  });

  it.each(['<5', 'next', '>=1.2.3 <=1.2.3', '>=1.2.3 <1.2.4', '>=2 <1'])(
    'refuses a range without a bounded support interval: %s',
    (range) => {
      expect(problem(range)).not.toEqual([]);
    },
  );

  it.each(['1.2.3', '=1.2.3', '1.2.3-beta.1', 'workspace:*', '1.2.3 || 1.2.4', '^1.0.0 || 2.0.0'])(
    'reject the exact pin %s',
    (range) => {
      expect(problem(range)).toEqual([
        `peer thing@${range} is an exact pin (use a caret range or workspace:^)`,
      ]);
    },
  );

  it.each([
    '*',
    '',
    'x',
    '< 0.8',
    '<6',
    '* - 5',
    'x - 4',
    'X - v0.x',
    '>=* <6',
    '1 - *',
    'latest',
    '>=1',
    '>1.2.0',
    '^1.0.0 || *',
    '>=1 <3 || >=4',
    '^1.0.0 || >=2',
    '^1.0.0 || * - 5',
    '^1.0.0 ||',
  ])('reject the open-ended range "%s"', (range) => {
    expect(problem(range)).toEqual([`peer thing@${range} is open-ended; list each tested major`]);
  });
});

describe('the imports of dist', () => {
  it('lists the modules that it imports, with the files, and skips built-ins and relative paths', () => {
    const { dir } = validPackage();
    writeFiles(dir, {
      'dist/esm/index.js': [
        "import { readFileSync } from 'node:fs';",
        "import path from 'path';",
        "import './other.js';",
        "import { x } from 'left-pad/lib/x';",
        "export * from '@scope/pkg/sub';",
        "const later = () => import('dynamic-one');",
        "const resolver = { require() {} }; resolver.require('not-a-module');",
        '// import "in-a-comment";',
        '',
      ].join('\n'),
    });

    const names = scanImports(dir)
      .external.filter(({ file }) => file === 'esm/index.js')
      .map(({ name }) => name)
      .sort();

    expect(names).toEqual(['@scope/pkg', 'dynamic-one', 'left-pad']);
  });

  it('finds external peer references through shared files for each entry', () => {
    const { dir, pkg } = validPackage();
    pkg.peerDependencies.vitest = '^5.0.0';

    writeFiles(dir, { 'dist/esm/index.js': "import '@evalmany/core';\n" });
    writeFiles(dir, { 'dist/esm/index.d.ts': "import type { TestAPI } from 'vitest';\n" });
    expect(entryPeerReferences(scanImports(dir), pkg)).toEqual(new Map());

    // Traverse shared imports for both entries without re-reading the files or losing the cycle.
    pkg.exports['./second'] = { default: './dist/esm/second.js' };
    writeFiles(dir, {
      'dist/esm/index.js': "export * from './inner.js';\n",
      'dist/esm/second.js': "export * from './inner.js';\n",
      'dist/esm/inner.js': "import './index.js';\nimport 'vitest/part';\n",
    });
    const reads = [];
    const scanned = scanImports(dir, (path, encoding) => {
      reads.push(path);
      return readFileSync(path, encoding);
    });
    expect(entryPeerReferences(scanned, pkg)).toEqual(
      new Map([
        ['@evalmany/thing', new Set(['vitest'])],
        ['@evalmany/thing/second', new Set(['vitest'])],
      ]),
    );
    expect(scanned.external.filter(({ name }) => name === 'vitest')).toHaveLength(2);
    expect(reads.filter((path) => path === join(dir, 'dist/esm/inner.js'))).toHaveLength(1);
  });
});

describe('the files of a tarball', () => {
  it('names each file that the package must hold and the tarball lacks', () => {
    const root = scratch('verify-packed-');
    writeFiles(root, { 'package/dist/esm/write.js': '', 'package/package.json': '{}' });
    execFileSync('tar', ['-czf', 'cases.tgz', 'package'], { cwd: root, timeout: 120_000 });

    const problems = packedFilesProblems({ name: '@evalmany/cases' }, join(root, 'cases.tgz'));

    expect(problems).toContain('packed @evalmany/cases is missing dist/esm/traces.js');
    expect(problems).toContain('packed @evalmany/cases is missing dist/cjs/write.js');
    expect(problems).not.toContain('packed @evalmany/cases is missing dist/esm/write.js');
    expect(packedFilesProblems({ name: '@evalmany/core' }, join(root, 'cases.tgz'))).toEqual([]);
  });

  it('requires the Anthropic ESM and CommonJS files in the judge tarball', () => {
    const root = scratch('verify-packed-');
    writeFiles(root, { 'package/package.json': '{}' });
    execFileSync('tar', ['-czf', 'judge.tgz', 'package'], { cwd: root, timeout: 120_000 });
    const problems = packedFilesProblems({ name: '@evalmany/judge' }, join(root, 'judge.tgz'));
    expect(problems).toContain('packed @evalmany/judge is missing dist/esm/anthropic.js');
    expect(problems).toContain('packed @evalmany/judge is missing dist/esm/anthropic.d.ts');
    expect(problems).toContain('packed @evalmany/judge is missing dist/cjs/anthropic.js');
    expect(problems).toContain('packed @evalmany/judge is missing dist/cjs/anthropic.d.ts');
  });

  it.each([
    ['the Unicode license', '@evalmany/scorers', 'UNICODE-LICENSE'],
    ['the dual-use disclosure', '@evalmany/redteam', 'DISCLOSURE'],
  ])('requires %s in the tarball of %s', (_what, name, file) => {
    const root = scratch('verify-packed-');
    writeFiles(root, { 'package/package.json': '{}' });
    execFileSync('tar', ['-czf', 'package.tgz', 'package'], { cwd: root, timeout: 120_000 });
    expect(packedFilesProblems({ name }, join(root, 'package.tgz'))).toEqual([
      `packed ${name} is missing ${file}`,
    ]);
  });

  it('reports a tarball that it cannot list', () => {
    const root = scratch('verify-packed-');

    const [problem] = packedFilesProblems({ name: '@evalmany/cases' }, join(root, 'missing.tgz'));

    expect(problem).toMatch(/^could not list the tarball of @evalmany\/cases/);
  });
});

describe('the packed CLI action pin', () => {
  it('checks valid and invalid pins even with an inherited Git directory', () => {
    const root = scratch('verify-action-pin-');
    const caller = scratch('verify-action-pin-caller-');
    scratchGit(caller).git('init', '--bare', '--quiet');
    vi.stubEnv('GIT_DIR', caller);
    try {
      const { git, env } = scratchGit(root);
      git('init');
      writeFiles(root, { 'action/action.yml': 'name: test\n' });
      git('add', 'action/action.yml');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.invalid',
        'commit',
        '-m',
        'fixture',
      );
      const sha = git('rev-parse', 'HEAD');
      const pin = 'package/dist/esm/commands/init/action-commit.js';
      const tarball = join(root, 'cli.tgz');
      const check = (value) => {
        writeFiles(root, { [pin]: `export const ACTION_COMMIT = '${value}';\n` });
        execFileSync('tar', ['-czf', 'cli.tgz', pin], {
          cwd: root,
          stdio: 'pipe',
          timeout: 120_000,
        });
        return actionPinProblems(tarball, root, env);
      };
      expect(check(sha)).toEqual([]);
      expect(check('f'.repeat(40))[0]).toContain('does not contain action/action.yml');
      expect(check('not-a-commit')).toEqual(['packed evalmany action pin is not a 40-hex commit']);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('relative links in a README', () => {
  it('finds the links that npm and PyPI cannot follow, and no link in code', () => {
    const markdown = [
      '[a](../a.md) [b](https://x.test) [c](mailto:me@x.test) [d](#top) [e](docs/e.md "title")',
      '`[f](f.md)`',
      '```',
      '[g](g.md)',
      '```',
      '[h]: ./h.md',
      '',
    ].join('\n');

    expect(relativeLinks(markdown)).toEqual(['../a.md', 'docs/e.md', './h.md']);
  });
});

describe('the rules for a Python distribution', () => {
  it('reads package metadata without syncing the shared environment', () => {
    const run = vi.spyOn(child, 'execFile').mockReturnValueOnce('[]');
    try {
      readPythonProjects();
      expect(run).toHaveBeenCalledWith(
        'uv',
        expect.arrayContaining(['run', '--no-sync']),
        expect.anything(),
      );
    } finally {
      run.mockRestore();
    }
  });

  const names = ['evalmany-core', 'evalmany-thing'];
  const project = (change = {}) => ({
    name: 'evalmany-thing',
    version: '0.1.0',
    dir: 'python/thing',
    dependencies: ['evalmany-core>=0.1.0,<0.2'],
    urls: {
      Repository: REPOSITORY,
      Issues: `${REPOSITORY}/issues`,
      Homepage: 'https://x.test',
      Documentation: 'https://evalmany.com',
    },
    keywords: ['evalmany'],
    ...change,
  });
  function pythonProblems(change, version = '0.1.0') {
    const sample = project(change);
    const extras = Object.entries(sample['optional-dependencies'] ?? {});
    const dir = scratch('verify-python-metadata-');
    writeFiles(dir, {
      'python/sample/pyproject.toml': [
        '[project]',
        `dependencies = ${JSON.stringify(sample.dependencies)}`,
        '[project.optional-dependencies]',
        ...extras.map(([name, values]) => `${name} = ${JSON.stringify(values)}`),
      ].join('\n'),
    });
    const [{ requirements }] = readPythonProjects(dir);
    return pythonRules.flatMap((rule) => rule({ ...sample, requirements }, names, version));
  }

  it('find nothing in a distribution that follows the policy', () => {
    expect(pythonProblems({})).toEqual([]);
  });

  it('allows the OpenTelemetry API as the integration of evalmany-report-otel only', () => {
    const otel = { dependencies: ['evalmany-core>=0.1.0,<0.2', 'opentelemetry-api>=1.45.2,<2'] };

    expect(pythonProblems({ ...otel, name: 'evalmany-report-otel' })).toEqual([]);
    expect(pythonProblems(otel).join('\n')).toContain(
      'requirement opentelemetry-api>=1.45.2,<2: not an evalmany distribution or an integration of evalmany-thing',
    );
  });

  it.each(['httpx>=0.28.1,<0.29', 'httpx2>=2.12,<3'])(
    'allows %s only as an optional integration of evalmany-replay',
    (integration) => {
      const replay = {
        dependencies: ['evalmany-core>=0.1.0,<0.2'],
        'optional-dependencies': { transport: [integration] },
      };
      expect(pythonProblems({ ...replay, name: 'evalmany-replay' })).toEqual([]);
      expect(pythonProblems(replay).join('\n')).toContain(
        `requirement ${integration}: not an evalmany distribution or an integration of evalmany-thing`,
      );
    },
  );

  it('refuses equal PEP 440 endpoints even when their release spellings differ', () => {
    expect(
      pythonProblems({ name: 'evalmany-replay', dependencies: ['httpx>=1.2,<=1.2.0'] }),
    ).toEqual([expect.stringContaining('httpx>=1.2,<=1.2.0')]);
  });

  it.each([
    'httpx[http2]>=0.28.1,<0.29; python_version >= "3.11"',
    'httpx~=0.28.1',
    'httpx==0.28.*',
  ])('accepts the bounded integration requirement %s', (requirement) => {
    expect(
      pythonProblems({ name: 'evalmany-replay', 'optional-dependencies': { more: [requirement] } }),
    ).toEqual([]);
  });

  it.each([
    [
      'a requirement that is not an evalmany distribution',
      { dependencies: ['requests>=2,<3'] },
      'requirement requests>=2,<3: not an evalmany distribution or an integration of evalmany-thing',
    ],
    [
      'an exact pin',
      { dependencies: ['evalmany-core==0.1.0'] },
      'requirement evalmany-core==0.1.0 is an exact pin (use a range: >=1,<2)',
    ],
    [
      'a requirement with no upper bound',
      { dependencies: ['evalmany-core>=0.1.0'] },
      'requirement evalmany-core>=0.1.0 is not bounded on both sides',
    ],
    [
      'a requirement in an extra',
      { 'optional-dependencies': { more: ['requests>=2,<3'] } },
      'requirement requests>=2,<3: not an evalmany distribution',
    ],
    [
      'a version that is not the version of the npm packages',
      { version: '0.2.0' },
      "version 0.2.0 differs from the npm packages' 0.1.0",
    ],
    [
      'a range of an evalmany distribution that is not the next minor',
      { dependencies: ['evalmany-core>=0.1.0,<1'] },
      'requirement evalmany-core>=0.1.0,<1: write evalmany-core>=0.1.0,<0.2',
    ],
    ['no repository URL', { urls: {} }, `urls.Repository is not ${REPOSITORY}`],
    ['no issues URL', { urls: { Repository: REPOSITORY, Homepage: 'x' } }, 'urls.Issues is not'],
    [
      'no homepage',
      { urls: { Repository: REPOSITORY, Issues: `${REPOSITORY}/issues` } },
      'has no urls.Homepage',
    ],
    ['no keyword evalmany', { keywords: [] }, 'keywords do not include "evalmany"'],
  ])('find %s', (_name, change, expected) => {
    const problems = pythonProblems(change);

    expect(
      problems.some((problem) => problem.includes(expected)),
      problems.join('\n'),
    ).toBe(true);
  });

  it('find a README that is missing or has a relative link', () => {
    const root = scratch('verify-python-');
    writeFiles(root, { 'README.md': 'See [the design](../../docs/design.md).\n' });

    expect(pythonProblems({ dir: root, readme: 'README.md' })).toEqual([
      'README.md: link ../../docs/design.md is relative; write the https:// address',
    ]);
    expect(pythonProblems({ dir: root, readme: 'MISSING.md' })).toEqual(['MISSING.md: missing']);
  });
});
