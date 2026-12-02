import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  actionPinProblems,
  entriesImportingPeer,
  packedFilesProblems,
  peerRangeProblems,
  pythonRules,
  relativeLinks,
  rules,
  scanImports,
  typecheckWorkspaceProblems,
} from '../verify-packages.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

// Each rule of `verify-packages.mjs` gets a package that breaks it. A rule that stops matching
// would otherwise show only when a real violation landed.

const REPOSITORY = 'https://github.com/lzehrung/trialkit';
const NODE_FLOOR = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  .engines.node;

const scratch = scratchFolders();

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
    'README.md': '# @trialkit/thing\n\nSee [the guide](https://example.com/guide).\n',
    'dist/esm/index.js': 'export const a = 1;\n',
    'dist/esm/index.d.ts': 'export declare const a = 1;\n',
    'dist/cjs/index.js': 'exports.a = 1;\n',
    'dist/cjs/index.d.ts': 'export declare const a = 1;\n',
  });
  const pkg = {
    name: '@trialkit/thing',
    version: '0.1.0',
    repository: { type: 'git', url: `git+${REPOSITORY}.git`, directory: 'packages/thing' },
    homepage: `${REPOSITORY}/tree/main/packages/thing#readme`,
    bugs: { url: `${REPOSITORY}/issues` },
    license: 'MIT',
    publishConfig: { access: 'public' },
    keywords: ['trialkit'],
    engines: { node: NODE_FLOOR },
    types: './dist/cjs/index.d.ts',
    exports: {
      '.': {
        import: { types: './dist/esm/index.d.ts', default: './dist/esm/index.js' },
        require: { types: './dist/cjs/index.d.ts', default: './dist/cjs/index.js' },
      },
      './package.json': './package.json',
    },
    peerDependencies: { '@trialkit/core': 'workspace:^' },
  };
  return { dir, pkg };
}

/** The problems that all the rules find in the package. */
const problemsOf = (pkg, dir) => rules.flatMap((rule) => rule(pkg, dir, scanImports(dir)));

describe('the package rules', () => {
  it('find nothing in a package that follows the policy', () => {
    const { pkg, dir } = validPackage();

    expect(problemsOf(pkg, dir)).toEqual([]);
  });

  it('requires the combined SPDX expression for scorers only', () => {
    const { pkg, dir } = validPackage();
    const scorers = { ...pkg, name: '@trialkit/scorers' };
    expect(problemsOf({ ...scorers, license: 'MIT AND Unicode-3.0' }, dir)).toEqual([]);
    expect(problemsOf(scorers, dir)).toEqual(['license is "MIT", expected "MIT AND Unicode-3.0"']);
    expect(problemsOf({ ...pkg, license: 'MIT AND Unicode-3.0' }, dir)).toContain(
      'license is "MIT AND Unicode-3.0", expected "MIT"',
    );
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
    ['no keyword trialkit', { keywords: ['eval'] }, 'keywords do not include "trialkit"'],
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
      'README.md': '# @trialkit/thing\n\nSee [the design](../../docs/design.md).\n',
    });

    expect(problemsOf(pkg, dir)).toEqual([
      'README.md: link ../../docs/design.md is relative; write the https:// address',
    ]);

    rmSync(join(dir, 'README.md'));
    expect(problemsOf(pkg, dir)).toEqual(['README.md: missing']);
  });

  it('find a module that dist imports and the package does not declare as a peer', () => {
    const { pkg, dir } = validPackage();
    writeFiles(dir, { 'dist/esm/index.js': "import 'left-pad';\nexport const a = 1;\n" });

    expect(problemsOf(pkg, dir)).toEqual([
      'dist imports left-pad, which is not a peer (in esm/index.js)',
    ]);
  });

  it('find a declaration file that references the types of a peer', () => {
    const { pkg, dir } = validPackage();
    writeFiles(dir, {
      'dist/esm/index.d.ts': "import type { Foo } from 'vitest';\nexport type A = Foo;\n",
    });

    const problems = problemsOf(
      { ...pkg, peerDependencies: { ...pkg.peerDependencies, vitest: '^5.0.0' } },
      dir,
    );

    expect(problems).toEqual(['esm/index.d.ts imports vitest']);
  });

  it.each([
    [
      'a built-in module',
      // `typeof performance` makes the compiler write this, when `@types/node` is installed.
      'export declare const clock: import("perf_hooks").Performance;\n',
      'perf_hooks',
    ],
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
      expect(refers(problemsOf({ ...pkg, name: '@trialkit/scorers' }, dir))).toEqual([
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
      const problems = problemsOf({ ...pkg, name: `@trialkit/${name}` }, dir);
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

    const scorers = { ...pkg, name: '@trialkit/scorers', license: 'MIT AND Unicode-3.0' };
    expect(problemsOf(scorers, dir)).toEqual([]);
  });

  it('find a Studio package that has another peer, and no bin, draft export or static folder', () => {
    const { pkg, dir } = validPackage();

    const problems = problemsOf({ ...pkg, name: '@trialkit/studio' }, dir);

    for (const expected of [
      'Studio must have @trialkit/core and trialkit as its only peers',
      'Studio must expose trialkit-studio as ./dist/esm/bin.js',
      'Studio must expose ./draft with ESM and CommonJS types and code',
      'Studio files must include static',
    ]) {
      expect(problems, expected).toContain(expected);
    }
  });

  it('find a case generation package without its dual subpath', () => {
    const { pkg, dir } = validPackage();

    expect(problemsOf({ ...pkg, name: '@trialkit/judge' }, dir)).toContain(
      '@trialkit/judge must expose ./generate with ESM and CommonJS types and code',
    );
  });

  it('requires the Anthropic dual subpath', () => {
    const { pkg, dir } = validPackage();
    expect(problemsOf({ ...pkg, name: '@trialkit/judge' }, dir)).toContain(
      '@trialkit/judge must expose ./anthropic with ESM and CommonJS types and code',
    );
  });

  it('requires the TypeSafe dual subpath', () => {
    const { pkg, dir } = validPackage();
    expect(problemsOf({ ...pkg, name: '@trialkit/judge' }, dir)).toContain(
      '@trialkit/judge must expose ./typesafe with ESM and CommonJS types and code',
    );
  });

  it('requires the trace dual subpath', () => {
    const { pkg, dir } = validPackage();
    expect(problemsOf({ ...pkg, name: '@trialkit/cases' }, dir)).toContain(
      '@trialkit/cases must expose ./traces with ESM and CommonJS types and code',
    );
  });
});

describe('the peer ranges', () => {
  const problem = (range) => peerRangeProblems({ peerDependencies: { thing: range } });

  it.each([
    '^1.0.0',
    '^4.1.12 || ^5.0.3',
    '^4.55.0 || ^5.0.0 || ^6.0.0 || ^7.0.0',
    '>=1 <3',
    '>=1 <3 || >=4 <5',
    '~1.2.3',
    '1.x',
    'workspace:^',
  ])('accept %s', (range) => {
    expect(problem(range)).toEqual([]);
  });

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
    'latest',
    '>=1',
    '>1.2.0',
    '^1.0.0 || *',
    '>=1 <3 || >=4',
    '^1.0.0 || >=2',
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
        '// import "in-a-comment";',
        '',
      ].join('\n'),
    });

    const names = scanImports(dir)
      .filter(({ file }) => file === 'esm/index.js')
      .map(({ name }) => name)
      .sort();

    expect(names).toEqual(['@scope/pkg', 'dynamic-one', 'left-pad']);
  });

  it('names the entries that cannot load without a peer, and no entry that imports a trialkit package', () => {
    const { dir, pkg } = validPackage();

    writeFiles(dir, { 'dist/esm/index.js': "import '@trialkit/core';\n" });
    expect(entriesImportingPeer(dir, pkg)).toEqual([]);

    writeFiles(dir, { 'dist/esm/index.js': "import 'vitest';\n" });
    expect(entriesImportingPeer(dir, pkg)).toEqual(['@trialkit/thing']);

    // The entry reaches the peer through another file of the package.
    writeFiles(dir, {
      'dist/esm/index.js': "export * from './inner.js';\n",
      'dist/esm/inner.js': "import 'vitest';\n",
    });
    expect(entriesImportingPeer(dir, pkg)).toEqual(['@trialkit/thing']);
  });
});

describe('the files of a tarball', () => {
  it('names each file that the package must hold and the tarball lacks', () => {
    const root = scratch('verify-packed-');
    writeFiles(root, { 'package/dist/esm/child.js': '', 'package/package.json': '{}' });
    execFileSync('tar', ['-czf', 'studio.tgz', 'package'], { cwd: root, timeout: 120_000 });

    const problems = packedFilesProblems({ name: '@trialkit/studio' }, join(root, 'studio.tgz'));

    expect(problems).toContain('packed @trialkit/studio is missing static/htmx.min.js');
    expect(problems).toContain('packed @trialkit/studio is missing dist/esm/draft.js');
    expect(problems).not.toContain('packed @trialkit/studio is missing dist/esm/child.js');
    expect(packedFilesProblems({ name: '@trialkit/core' }, join(root, 'studio.tgz'))).toEqual([]);
  });

  it('requires the Anthropic ESM and CommonJS files in the judge tarball', () => {
    const root = scratch('verify-packed-');
    writeFiles(root, { 'package/package.json': '{}' });
    execFileSync('tar', ['-czf', 'judge.tgz', 'package'], { cwd: root, timeout: 120_000 });
    const problems = packedFilesProblems({ name: '@trialkit/judge' }, join(root, 'judge.tgz'));
    expect(problems).toContain('packed @trialkit/judge is missing dist/esm/anthropic.js');
    expect(problems).toContain('packed @trialkit/judge is missing dist/esm/anthropic.d.ts');
    expect(problems).toContain('packed @trialkit/judge is missing dist/cjs/anthropic.js');
    expect(problems).toContain('packed @trialkit/judge is missing dist/cjs/anthropic.d.ts');
  });

  it('requires the Unicode license in the scorer tarball', () => {
    const root = scratch('verify-packed-');
    writeFiles(root, { 'package/package.json': '{}' });
    execFileSync('tar', ['-czf', 'scorers.tgz', 'package'], { cwd: root, timeout: 120_000 });
    expect(packedFilesProblems({ name: '@trialkit/scorers' }, join(root, 'scorers.tgz'))).toEqual([
      'packed @trialkit/scorers is missing UNICODE-LICENSE',
    ]);
  });

  it('reports a tarball that it cannot list', () => {
    const root = scratch('verify-packed-');

    const [problem] = packedFilesProblems({ name: '@trialkit/studio' }, join(root, 'missing.tgz'));

    expect(problem).toMatch(/^could not list the tarball of @trialkit\/studio/);
  });
});

describe('the packed CLI action pin', () => {
  // Four Git commands and three archives, each limited to 120 s, plus 60 s for the checks.
  it('accepts a commit with the action and rejects bad or absent pins', {
    timeout: 4 * 120_000 + 3 * 120_000 + 60_000,
  }, () => {
    const root = scratch('verify-action-pin-');
    const git = (...args) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 120_000 });
    git('init');
    writeFiles(root, { 'action/action.yml': 'name: test\n' });
    git('add', 'action/action.yml');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
    const sha = git('rev-parse', 'HEAD').trim();
    const pin = 'package/dist/esm/commands/init/action-commit.js';
    const tarball = join(root, 'cli.tgz');
    const pack = (value) => {
      writeFiles(root, { [pin]: `export const ACTION_COMMIT = '${value}';\n` });
      execFileSync('tar', ['-czf', 'cli.tgz', pin], { cwd: root, stdio: 'pipe', timeout: 120_000 });
    };
    pack(sha);
    expect(actionPinProblems(tarball, root)).toEqual([]);
    pack('f'.repeat(40));
    expect(actionPinProblems(tarball, root)[0]).toContain('does not contain action/action.yml');
    pack('not-a-commit');
    expect(actionPinProblems(tarball, root)).toEqual([
      'packed trialkit action pin is not a 40-hex commit',
    ]);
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
  const names = ['trialkit-core', 'trialkit-thing'];
  const project = (change = {}) => ({
    name: 'trialkit-thing',
    version: '0.1.0',
    dir: 'python/thing',
    dependencies: ['trialkit-core>=0.1.0,<0.2'],
    urls: { Repository: REPOSITORY, Issues: `${REPOSITORY}/issues`, Homepage: 'https://x.test' },
    keywords: ['trialkit'],
    ...change,
  });
  const pythonProblems = (change, version = '0.1.0') =>
    pythonRules.flatMap((rule) => rule(project(change), names, version));

  it('find nothing in a distribution that follows the policy', () => {
    expect(pythonProblems({})).toEqual([]);
  });

  it('allows the OpenTelemetry API as the integration of trialkit-report-otel only', () => {
    const otel = { dependencies: ['trialkit-core>=0.1.0,<0.2', 'opentelemetry-api>=1.45.2,<2'] };

    expect(pythonProblems({ ...otel, name: 'trialkit-report-otel' })).toEqual([]);
    expect(pythonProblems(otel).join('\n')).toContain(
      'requirement opentelemetry-api>=1.45.2,<2: not a trialkit distribution or an integration of trialkit-thing',
    );
  });

  it.each(['httpx>=0.28.1,<0.29', 'httpx2>=2.12,<3'])(
    'allows %s only as an optional integration of trialkit-replay',
    (integration) => {
      const replay = {
        dependencies: ['trialkit-core>=0.1.0,<0.2'],
        'optional-dependencies': { transport: [integration] },
      };
      expect(pythonProblems({ ...replay, name: 'trialkit-replay' })).toEqual([]);
      expect(pythonProblems(replay).join('\n')).toContain(
        `requirement ${integration}: not a trialkit distribution or an integration of trialkit-thing`,
      );
    },
  );

  it.each([
    [
      'a requirement that is not a trialkit distribution',
      { dependencies: ['requests>=2,<3'] },
      'requirement requests>=2,<3: not a trialkit distribution or an integration of trialkit-thing',
    ],
    [
      'an exact pin',
      { dependencies: ['trialkit-core==0.1.0'] },
      'requirement trialkit-core==0.1.0 is an exact pin (use a range: >=1,<2)',
    ],
    [
      'a requirement with no upper bound',
      { dependencies: ['trialkit-core>=0.1.0'] },
      'requirement trialkit-core>=0.1.0 is not bounded on both sides',
    ],
    [
      'a requirement in an extra',
      { 'optional-dependencies': { more: ['requests>=2,<3'] } },
      'requirement requests>=2,<3: not a trialkit distribution',
    ],
    [
      'a version that is not the version of the npm packages',
      { version: '0.2.0' },
      "version 0.2.0 differs from the npm packages' 0.1.0",
    ],
    [
      'a range of a trialkit distribution that is not the next minor',
      { dependencies: ['trialkit-core>=0.1.0,<1'] },
      'requirement trialkit-core>=0.1.0,<1: write trialkit-core>=0.1.0,<0.2',
    ],
    ['no repository URL', { urls: {} }, `urls.Repository is not ${REPOSITORY}`],
    ['no issues URL', { urls: { Repository: REPOSITORY, Homepage: 'x' } }, 'urls.Issues is not'],
    [
      'no homepage',
      { urls: { Repository: REPOSITORY, Issues: `${REPOSITORY}/issues` } },
      'has no urls.Homepage',
    ],
    ['no keyword trialkit', { keywords: [] }, 'keywords do not include "trialkit"'],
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
