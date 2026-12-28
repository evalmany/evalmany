import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  npmSnapshots,
  pythonSnapshots,
  surfaceProblems,
  unifiedDiff,
  writeSnapshots,
} from '../api-surface.mjs';
import { scratchFolders, writeFiles as writeText } from './helpers.mjs';

const scratch = scratchFolders();

/** Write files; a value that is not a string is the content of a JSON file. */
function writeFiles(dir, files) {
  const text = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
  writeText(
    dir,
    Object.fromEntries(Object.entries(files).map(([name, value]) => [name, text(value)])),
  );
}

/** The declarations of the fixture package. `Local` is not exported, but `Options` carries it. */
const FILES = {
  index: `import type { Peer } from 'peer-lib';
export type { Mode } from './types.js';
export { helper } from './helper.js';
export type { Peer };

/** Greets. The comment is not part of the API. */
export declare function greet(name: string, options?: Options): string;
export declare const LIMIT = 3;
export interface Options {
    local: Local;
    peer?: Peer;
}
interface Local {
    loud: boolean;
}
`,
  helper: `export declare function helper(input: import("./types.js").Input): void;
`,
  types: `export type Mode = 'fast' | 'slow';
export interface Input {
    id: string;
}
`,
  unreached: 'export declare const unreached = 1;\n',
};

/** A published package `@fixture/thing` with built declarations, in a new workspace. */
function workspace(files = {}) {
  const root = scratch('api-surface-');
  const dual = (name) => ({
    import: { types: `./dist/esm/${name}.d.ts`, default: `./dist/esm/${name}.js` },
    require: { types: `./dist/cjs/${name}.d.ts`, default: `./dist/cjs/${name}.js` },
  });
  const declarations = {};
  for (const [name, text] of Object.entries({ ...FILES, ...files })) {
    for (const kind of ['esm', 'cjs'])
      declarations[`packages/thing/dist/${kind}/${name}.d.ts`] = text;
  }
  writeFiles(root, {
    'packages/thing/package.json': {
      name: '@fixture/thing',
      bin: { thing: './dist/esm/bin.js' },
      exports: { '.': dual('index'), './package.json': './package.json' },
    },
    ...declarations,
    // A private package has no snapshot.
    'packages/hidden/package.json': { name: '@fixture/hidden', private: true, exports: {} },
  });
  return root;
}

/** Write the snapshots of the workspace as `pnpm api:update` does. */
function locked(files) {
  const root = workspace(files);
  writeSnapshots(root, npmSnapshots(root));
  return root;
}

const check = (root) => surfaceProblems(root, npmSnapshots(root));
const NAME = 'api/npm/fixture-thing.txt';

describe('the snapshot of a TypeScript package', () => {
  it('holds each declaration file that the exports reach, without comments or blank lines', () => {
    const snapshots = npmSnapshots(workspace());

    expect([...snapshots.keys()]).toEqual([NAME]);
    const text = snapshots.get(NAME);
    expect(text.startsWith('# @fixture/thing\n\nbin: thing\n\nexports:\n')).toBe(true);
    const headers = [...text.matchAll(/^=== (.*) ===$/gm)].map(([, file]) => file);
    expect(headers).toEqual(
      ['cjs', 'esm'].flatMap((kind) =>
        ['helper', 'index', 'types'].map((name) => `dist/${kind}/${name}.d.ts`),
      ),
    );
    // Statements are in order of their names. A statement without a name goes first.
    expect(text).toContain(
      [
        "import type { Peer } from 'peer-lib';",
        'export declare const LIMIT = 3;',
        'interface Local {',
        '    loud: boolean;',
        '}',
        'export interface Options {',
        '    local: Local;',
        '    peer?: Peer;',
        '}',
        'export declare function greet(name: string, options?: Options): string;',
      ].join('\n'),
    );
    expect(text).toContain(
      'export declare function helper(input: import("./types.js").Input): void;',
    );
    expect(text).not.toContain('unreached');
    expect(text).not.toContain('Greets');
  });

  it('fails for a built package without the declaration file of an entry', () => {
    const root = workspace();
    writeFiles(root, {
      'packages/thing/package.json': {
        name: '@fixture/thing',
        exports: { '.': { types: './dist/missing.d.ts', default: './dist/missing.js' } },
      },
    });

    expect(() => npmSnapshots(root)).toThrow(
      '@fixture/thing: dist/missing.d.ts is missing: run pnpm build',
    );
  });
});

describe('the snapshot of the declarations of a package', () => {
  it('maps each subpath and condition to its declaration file in the header', () => {
    const text = npmSnapshots(workspace()).get(NAME);

    expect(text).toContain(
      '\nexports:\n. import.types: dist/esm/index.d.ts\n. require.types: dist/cjs/index.d.ts\n',
    );
  });

  it('maps relative imports to declaration files and never reads JavaScript', () => {
    const root = workspace();
    writeFiles(root, {
      'packages/thing/dist/esm/index.d.ts': `${FILES.index}export * from './dir/index.js';\nexport * from './legacy.cjs';\nexport * from './modern.mjs';\n`,
      'packages/thing/dist/esm/dir/index.d.ts': 'export declare const fromDir = 1;\n',
      'packages/thing/dist/esm/legacy.d.cts': 'export declare const fromCts = 1;\n',
      'packages/thing/dist/esm/modern.d.mts': 'export declare const fromMts = 1;\n',
      'packages/thing/dist/esm/dir/index.js': 'export const junkIndex = 1;\n',
      'packages/thing/dist/esm/legacy.cjs': 'exports.junkCjs = 1;\n',
      'packages/thing/dist/esm/modern.mjs': 'export const junkMjs = 1;\n',
    });

    const text = npmSnapshots(root).get(NAME);

    for (const file of ['dir/index.d.ts', 'legacy.d.cts', 'modern.d.mts']) {
      expect(text).toContain(`=== dist/esm/${file} ===`);
    }
    for (const name of ['fromDir', 'fromCts', 'fromMts']) expect(text).toContain(name);
    expect(text).not.toContain('junk');
  });

  it.each(['./dir', './missing'])('fails for the import %s without an extension', (specifier) => {
    const root = workspace();
    writeFiles(root, {
      'packages/thing/dist/esm/index.d.ts': `${FILES.index}export * from '${specifier}';\n`,
      'packages/thing/dist/esm/dir/index.d.ts': 'export declare const fromDir = 1;\n',
    });

    expect(() => npmSnapshots(root)).toThrow(
      `dist/esm/index.d.ts imports ${specifier} without an extension`,
    );
  });

  it('fails for an import that has no declaration file', () => {
    const root = workspace();
    writeFiles(root, {
      'packages/thing/dist/esm/index.d.ts': `${FILES.index}export * from './missing.js';\n`,
      'packages/thing/dist/esm/missing.js': 'export const only = 1;\n',
    });

    expect(() => npmSnapshots(root)).toThrow(
      'dist/esm/index.d.ts imports ./missing.js, which has no declaration file',
    );
  });

  it('keeps the whitespace inside string and template literals', () => {
    const root = workspace();
    const declarations = "export type Msg = 'a  b';\nexport declare const note = `x  \n\n  y`;\n";
    writeFiles(root, { 'packages/thing/dist/esm/index.d.ts': declarations });

    const text = npmSnapshots(root).get(NAME);

    expect(text).toContain(declarations.replace(/\n$/, '').split('\n')[0]);
    expect(text).toContain('export declare const note = `x  \n\n  y`;');
  });
});

describe('the API check of a TypeScript package', () => {
  it('passes when nothing changed', () => {
    expect(check(locked())).toEqual([]);
  });

  const esm = (text) => ({ 'packages/thing/dist/esm/index.d.ts': text });
  const cjs = (text) => ({ 'packages/thing/dist/cjs/index.d.ts': text });
  const index = FILES.index;
  it.each([
    [
      'an added export',
      esm(`${index}export declare function added(): void;\n`),
      '+export declare function added(): void;',
    ],
    [
      'a removed export',
      esm(index.replace('export declare const LIMIT = 3;\n', '')),
      '-export declare const LIMIT = 3;',
    ],
    [
      'a changed signature',
      esm(index.replace('name: string,', 'name: number,')),
      '+export declare function greet(name: number, options?: Options): string;',
    ],
    [
      'a change in the CommonJS declarations only',
      cjs(index.replace('options?: Options', 'options: Options')),
      '+export declare function greet(name: string, options: Options): string;',
    ],
    [
      'a type-only export that becomes a runtime export',
      esm(
        index.replace(
          "export type { Mode } from './types.js';",
          "export { Mode } from './types.js';",
        ),
      ),
      "+export { Mode } from './types.js';",
    ],
    [
      'a change inside a local type that an option type carries',
      esm(index.replace('loud: boolean;', 'loud: string;')),
      '+    loud: string;',
    ],
    [
      'a change in a declaration file that the entry imports',
      { 'packages/thing/dist/esm/types.d.ts': FILES.types.replace('id: string', 'id: number') },
      '+    id: number;',
    ],
  ])('fails for %s, and names the package and the change', (_name, files, line) => {
    const root = locked();
    writeFiles(root, files);

    const [problem, ...others] = check(root);

    expect(others).toEqual([]);
    expect(problem).toContain(`${NAME}: the public API changed`);
    expect(problem.split('\n')).toContain(line);
  });

  it('fails for a subpath that points at another declaration file', () => {
    const root = locked();
    writeFiles(root, {
      'packages/thing/package.json': {
        name: '@fixture/thing',
        bin: { thing: './dist/esm/bin.js' },
        exports: {
          '.': {
            import: { types: './dist/esm/index.d.ts', default: './dist/esm/index.js' },
            require: { types: './dist/esm/index.d.ts', default: './dist/cjs/index.js' },
          },
        },
      },
    });

    const [problem] = check(root);

    expect(problem.split('\n')).toContain('-. require.types: dist/cjs/index.d.ts');
    expect(problem.split('\n')).toContain('+. require.types: dist/esm/index.d.ts');
  });

  it('fails for an added entry of the exports map', () => {
    const root = locked();
    writeFiles(root, {
      'packages/thing/package.json': {
        name: '@fixture/thing',
        exports: {
          '.': { types: './dist/esm/index.d.ts', default: './dist/esm/index.js' },
          './extra': { types: './dist/esm/types.d.ts', default: './dist/esm/types.js' },
        },
      },
    });

    const [problem] = check(root);

    expect(problem).toContain('the public API changed');
    expect(problem.split('\n')).toContain('+./extra types: dist/esm/types.d.ts');
  });

  it('passes when the declarations are reordered or have other comments and line ends', () => {
    const root = locked();
    // The order of the members of an interface is part of its declaration: keep it.
    const reordered = [
      '// A new comment.',
      '/* Another, with a `}` in it. */',
      "import type { Peer } from 'peer-lib';",
      'export type { Peer };',
      "export type { Mode } from './types.js';",
      'interface Local {',
      '    loud: boolean; // trailing',
      '}',
      'export interface Options {',
      '    local: Local;',
      '    peer?: Peer;',
      '}',
      '',
      '',
      'export declare const LIMIT = 3;',
      'export declare function greet(name: string, options?: Options): string;   ',
      "export { helper } from './helper.js';",
      '//# sourceMappingURL=index.d.ts.map',
    ];
    writeFiles(root, esm(reordered.join('\r\n')));

    expect(check(root)).toEqual([]);
  });

  it('passes when a snapshot file has Windows line ends', () => {
    const root = locked();
    const file = join(root, NAME);
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\n', '\r\n'));

    expect(check(root)).toEqual([]);
  });

  it('fails for a package without a snapshot and for a snapshot without a package', () => {
    const root = locked();
    writeFiles(root, {
      'packages/other/package.json': {
        name: '@fixture/other',
        exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
      },
      'packages/other/dist/index.d.ts': 'export declare const other: number;\n',
      'api/npm/fixture-gone.txt': '# @fixture/gone\n',
    });

    const problems = check(root);

    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain(
      'api/npm/fixture-gone.txt: no published package has this snapshot',
    );
    expect(problems[1]).toContain('api/npm/fixture-other.txt: a new package has no snapshot');
  });

  it('writes the snapshots again and removes the file of a package that is gone', () => {
    const root = locked({ 'api/npm/fixture-gone.txt': '# @fixture/gone\n' });
    writeFiles(root, esm(`${FILES.index}export declare const more: 1;\n`));

    writeSnapshots(root, npmSnapshots(root));

    expect(check(root)).toEqual([]);
    expect(() => readFileSync(join(root, 'api/npm/fixture-gone.txt'))).toThrow();
  });
});

describe('the diff of a snapshot', () => {
  it('shows the changed lines with context in hunks', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', ''].join('\n');
    const after = ['a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'K', ''].join('\n');

    expect(unifiedDiff(before, after, 'x.txt')).toBe(
      [
        '--- a/x.txt',
        '+++ b/x.txt',
        '@@ -1,5 +1,5 @@',
        ' a',
        '-b',
        '+B',
        ' c',
        ' d',
        ' e',
        '@@ -8,4 +8,4 @@',
        ' h',
        ' i',
        ' j',
        '-k',
        '+K',
      ].join('\n'),
    );
  });

  it('shows a whole new file as added lines', () => {
    expect(unifiedDiff('', 'a\nb\n', 'x.txt')).toBe(
      ['--- a/x.txt', '+++ b/x.txt', '@@ -1,0 +1,2 @@', '+a', '+b'].join('\n'),
    );
  });
});

describe('the snapshot of a Python distribution', () => {
  const IMPL = `from typing import Literal, TypeAlias, TypedDict

Choice: TypeAlias = Literal["all", "majority"]
Outcome = str | int


class Options(TypedDict):
    name: str
    loud: bool


def greet(name: str, *, mode: Literal["a", "b"] = "a", times: int = 1) -> str:
    return name


class Greeter:
    kind: str = "friendly"

    def __init__(self, name: str) -> None:
        self.name = name

    @property
    def label(self) -> str:
        return self.name
`;

  const TYPES = `from typing import TypedDict


class Mode(TypedDict):
    key: str
`;
  const TOOLS = `from ._types import Mode


def tool(mode: Mode, x: int = 1) -> int:
    return x
`;

  function distribution(impl = IMPL, types = TYPES) {
    const root = scratch('api-surface-python-');
    writeFiles(root, {
      'python/thing/pyproject.toml': [
        '[project]',
        'name = "fixture-thing"',
        '[tool.uv.build-backend]',
        'module-name = "fixturemod"',
        '',
      ].join('\n'),
      'python/thing/src/fixturemod/__init__.py':
        'from ._impl import Choice, Outcome, greet as hello\n\n__all__ = ["Choice", "Outcome", "hello"]\n',
      'python/thing/src/fixturemod/_impl.py': impl,
      // No public stub imports this one.
      'python/thing/src/fixturemod/_other.py': 'def hidden() -> None: ...\n',
      // The signature of a public module uses a type of this one.
      'python/thing/src/fixturemod/_types.py': types,
      'python/thing/src/fixturemod/tools.py': TOOLS,
    });
    return root;
  }

  const PY_NAME = 'api/python/fixture-thing.txt';
  const text = (root) => pythonSnapshots(root).get(PY_NAME);

  it('holds the stubs of the public modules and of the modules that their stubs import', () => {
    const snapshots = pythonSnapshots(distribution());

    expect([...snapshots.keys()]).toEqual([PY_NAME]);
    const snapshot = snapshots.get(PY_NAME);
    expect(snapshot).toContain('=== fixturemod/__init__.pyi ===');
    expect(snapshot).toContain('=== fixturemod/_impl.pyi ===');
    expect(snapshot).toContain('=== fixturemod/tools.pyi ===');
    expect(snapshot).toContain('=== fixturemod/_types.pyi ===');
    expect(snapshot).not.toContain('_other');
    expect(snapshot).not.toContain('hidden');
    expect(snapshot).toContain(
      "def greet(name: str, *, mode: Literal['a', 'b'] = 'a', times: int = 1) -> str: ...",
    );
    expect(snapshot).toContain('class Options(TypedDict):\n    name: str\n    loud: bool');
    expect(snapshot).toContain('    @property\n    def label(self) -> str: ...');
  });

  it.each([
    [
      'a changed literal default',
      IMPL.replace('mode: Literal["a", "b"] = "a"', 'mode: Literal["a", "b"] = "b"'),
    ],
    ['a changed literal type', IMPL.replace('Literal["a", "b"]', 'Literal["a", "b", "c"]')],
    [
      'an added key of a TypedDict',
      IMPL.replace('    loud: bool\n', '    loud: bool\n    extra: int\n'),
    ],
    [
      'a property that becomes an attribute',
      IMPL.replace(
        '    @property\n    def label(self) -> str:\n        return self.name\n',
        '    label: str = ""\n',
      ),
    ],
    ['a changed signature', IMPL.replace('times: int = 1', 'times: int = 2')],
  ])('detects %s', (_name, changed) => {
    expect(text(distribution(changed))).not.toBe(text(distribution()));
  });

  it('detects a change in a module behind a renamed export, and in a type of a signature', () => {
    const before = text(distribution());
    const renamed = IMPL.replace('times: int = 1', 'times: int = 5');
    const retyped = TYPES.replace('key: str', 'key: int');

    expect(text(distribution(renamed))).not.toBe(before);
    expect(text(distribution(IMPL, retyped))).not.toBe(before);
    expect(before).toContain('def greet(name: str');
  });

  it('detects a narrowed public alias and records inferred alias contents', () => {
    const before = text(distribution());
    const narrowed = IMPL.replace('Literal["all", "majority"]', 'Literal["all"]');
    expect(text(distribution(narrowed))).not.toBe(before);
    expect(before).toContain("Choice: TypeAlias = Literal['all', 'majority']");
    expect(before).toContain('Outcome = str | int');
  });

  it('does not detect a comment or a changed body', () => {
    const same = IMPL.replace('    return name\n', '    # A comment.\n    return name.upper()\n');

    expect(text(distribution(same))).toBe(text(distribution()));
  });

  it('has the same text with Windows line ends in the source', () => {
    expect(text(distribution(IMPL.replaceAll('\n', '\r\n')))).toBe(text(distribution()));
  });
});
