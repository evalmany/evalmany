import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { docCodeProblems, typeScriptDocs } from '../check-doc-code.mjs';
import { findCompilers } from '../compilers.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

// Each rule of `check-doc-code.mjs` gets a doc that breaks it. A rule that stops matching would
// otherwise show only when a real doc went wrong. The checks that need a compiler use the built
// packages of this repository (`pnpm build` runs before `pnpm test`).

const scratch = scratchFolders();

/** A Markdown text: the lines, then a TypeScript block of `code` (the fence is on line 3). */
const doc = (code) => `# Doc\n\n\`\`\`ts\n${code}\n\`\`\`\n`;

/** Only the TypeScript 7 compiler. */
const native = findCompilers().filter((compiler) => compiler.name === 'typescript');
/** The lowest TypeScript that evalmany supports. It reads a file with no import as a script. */
const lowest = findCompilers().filter((compiler) => compiler.name === 'typescript-5.4');

const problemsOf = (sources, options = {}) =>
  docCodeProblems({ sources, compilers: native, ...options });

describe('typeScriptDocs', () => {
  it('lists the README, the guide, the migration notes and the design, then the contracts of spec/, then the README of each package and each example', () => {
    const root = scratch('check-doc-code-docs-');
    writeFiles(root, {
      'packages/vitest/README.md': '# @evalmany/vitest\n',
      'packages/core/README.md': '# @evalmany/core\n',
      'packages/AGENTS.md': 'Rules.\n',
      'spec/values.md': '# Values\n',
      'spec/AGENTS.md': 'Rules.\n',
      'examples/minimal/README.md': '# minimal\n',
    });

    expect(typeScriptDocs(root)).toEqual([
      'README.md',
      'docs/guide.md',
      'docs/migrating.md',
      'docs/design.md',
      'spec/values.md',
      'packages/core/README.md',
      'packages/vitest/README.md',
      'examples/minimal/README.md',
    ]);
  });

  it('lists the docs of this repository, with the README of the core package, a contract of spec/ and the README of an example', () => {
    expect(typeScriptDocs()).toEqual(
      expect.arrayContaining([
        'packages/core/README.md',
        'spec/values.md',
        'examples/config-from-db/README.md',
      ]),
    );
  });
});

// Two compiler calls can each use 300 s; 120 s remains for setup and cleanup.
describe('docCodeProblems', { timeout: 2 * 300_000 + 120_000 }, () => {
  it('finds nothing in a doc whose code compiles against the built packages', () => {
    const code = [
      "import { defineEval } from '@evalmany/core';",
      '',
      "export default defineEval({ name: 'a', dataset: { cases: [{ id: 'x', input: 1 }] }, task: (n: number) => n, scorers: [] });",
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': doc(code) })).toEqual([]);
  });

  it('names the doc and the line of a type error', () => {
    const code = ['const fine = 1;', "const wrong: number = 'text';"].join('\n');

    expect(problemsOf({ 'docs/a.md': doc(code) })).toEqual([
      "docs/a.md:5: TS2322: Type 'string' is not assignable to type 'number'.",
    ]);
  });

  it('checks the names that the built packages export', () => {
    const problems = problemsOf({ 'docs/a.md': doc("import { nothing } from '@evalmany/core';") });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/a\.md:4: TS\d+: .*nothing/);
  });

  it('maps a package that the root of the repository does not link, and its subpaths', () => {
    const code = [
      "import { describeEval } from '@evalmany/vitest';",
      "import { readYamlCases } from '@evalmany/cases/yaml';",
      'export const both = [describeEval, readYamlCases];',
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': doc(code) })).toEqual([]);
  });

  it('requires a block to import or define its app names', () => {
    const code = 'export const a = client;';

    expect(problemsOf({ 'docs/a.md': doc(code) })).toEqual([
      "docs/a.md:4: TS2304: Cannot find name 'client'.",
    ]);
  });

  it('lets a doc import a module of the app that the prelude declares, and no other', () => {
    const code = [
      "import { classifyEval } from './classify.eval';",
      "import { nothing } from './nothing.ts';",
      'export const a = [classifyEval, nothing];',
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': doc(code) })).toEqual([
      "docs/a.md:5: TS2307: Cannot find module './nothing.ts' or its corresponding type declarations. (declare imported app modules in scripts/doc-code-app/)",
    ]);
  });

  it('makes each block a module, so that two blocks declare the same name', () => {
    const text = `${doc('const same = 1;')}\n${doc('const same = 2;')}`;

    expect(problemsOf({ 'docs/a.md': text }, { compilers: lowest })).toEqual([]);
  });

  it('leaves out a block that has its reason above it', () => {
    const text = [
      '# Doc',
      '',
      '<!-- not type-checked: the API of another tool -->',
      '```ts',
      'another.tool();',
      '```',
      '',
      '```ts',
      'const fine = 1;',
      '```',
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': text })).toEqual([]);
  });

  it('fails for a doc with no TypeScript block, so that the check never passes on nothing', () => {
    expect(problemsOf({ 'docs/a.md': '# Doc\n\nNo code.\n' })).toEqual([
      'docs/a.md: found no TypeScript block to check',
    ]);
  });

  it('fails for a doc whose blocks are all left out, so that opting out cannot empty the check', () => {
    const text = [
      '# Doc',
      '',
      '<!-- not type-checked: the API of another tool -->',
      '```ts',
      'another.tool();',
      '```',
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': text })).toEqual([
      'docs/a.md: found no TypeScript block to check',
    ]);
  });

  it('fails for the README of a package with no TypeScript block', () => {
    expect(problemsOf({ 'packages/a/README.md': '# a\n\nNo code.\n' })).toEqual([
      'packages/a/README.md: found no TypeScript block to check',
    ]);
  });

  it('compiles the blocks of the README of a package, and names it by its path', () => {
    const code = "const wrong: number = 'text';";

    expect(problemsOf({ 'packages/a/README.md': doc(code) })).toEqual([
      "packages/a/README.md:4: TS2322: Type 'string' is not assignable to type 'number'.",
    ]);
  });

  it('compiles the blocks of a contract of spec/ and of the README of an example, and lets them have none', () => {
    const wrong = "const wrong: number = 'text';";

    expect(problemsOf({ 'spec/a.md': doc(wrong) })).toEqual([
      "spec/a.md:4: TS2322: Type 'string' is not assignable to type 'number'.",
    ]);
    expect(problemsOf({ 'examples/a/README.md': doc(wrong) })).toEqual([
      "examples/a/README.md:4: TS2322: Type 'string' is not assignable to type 'number'.",
    ]);
    expect(
      problemsOf({
        'spec/a.md': '# Spec\n\nNo code.\n',
        'examples/a/README.md': '# a\n\nNo code.\n',
      }),
    ).toEqual([]);
  });

  it('lets the design have no block or leave its blocks out, and compiles the blocks that it keeps', () => {
    const optedOut = [
      '# Design',
      '',
      '<!-- not type-checked: pseudo-code -->',
      '```ts',
      'another.tool();',
      '```',
    ].join('\n');

    expect(problemsOf({ 'docs/design.md': '# Design\n\nNo code.\n' })).toEqual([]);
    expect(problemsOf({ 'docs/design.md': optedOut })).toEqual([]);
    expect(problemsOf({ 'docs/design.md': doc("const wrong: number = 'text';") })).toEqual([
      "docs/design.md:4: TS2322: Type 'string' is not assignable to type 'number'.",
    ]);
  });

  it('asks for the build when a package has no declaration file', () => {
    const root = scratch('check-doc-code-');
    writeFiles(root, {
      'packages/core/package.json': JSON.stringify({
        name: '@evalmany/core',
        exports: { '.': { import: { types: './dist/esm/index.d.ts' } } },
      }),
    });

    expect(problemsOf({ 'docs/a.md': doc('const a = 1;') }, { root })).toContain(
      'packages/core/dist/esm/index.d.ts is missing: run pnpm build',
    );
  });

  it('asks for the install when the tool that an adapter wraps is not installed', () => {
    const root = scratch('check-doc-code-');
    writeFiles(root, { 'packages/jest/package.json': JSON.stringify({ name: '@evalmany/jest' }) });

    expect(problemsOf({ 'docs/a.md': doc('const a = 1;') }, { root })).toEqual([
      '@jest/globals is not installed for packages/jest: run pnpm install',
      'expect is not installed for @jest/globals: run pnpm install',
      'openai is not installed for packages/replay: run pnpm install',
    ]);
  });

  it('resolves the modules that the README of an adapter imports from its tool', () => {
    const code = [
      "import { expect } from '@jest/globals';",
      "import type { Scorer } from '@evalmany/core';",
      '',
      "declare module 'expect' {",
      '  interface Matchers<R extends void | Promise<void>, T = unknown> {',
      '    toPass<I, O, E>(scorer: Scorer<I, O, E>, expected?: E): Promise<void>;',
      '  }',
      '}',
      '',
      'export const check = expect(1).toBe(1);',
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': doc(code) })).toEqual([]);
  });

  it('uses the app fixture when a relative import also matches the prelude wildcard', () => {
    const root = scratch('check-doc-code-precedence-');
    const repository = join(import.meta.dirname, '../..');
    mkdirSync(join(root, 'packages'));
    mkdirSync(join(root, 'node_modules/@jest'), { recursive: true });
    mkdirSync(join(root, 'node_modules/@types'));
    const dependencies = {
      '@jest/globals': 'packages/jest/node_modules/@jest/globals',
      '@types/node': 'node_modules/@types/node',
      openai: 'packages/replay/node_modules/openai',
    };
    for (const [name, path] of Object.entries(dependencies)) {
      symlinkSync(
        realpathSync.native(join(repository, path)),
        join(root, 'node_modules', name),
        'junction',
      );
    }
    writeFiles(root, {
      'scripts/doc-code-app/shop.d.ts': 'export function price(id: number): number;\n',
      'scripts/doc-code-prelude.d.ts':
        "declare module '*/shop.ts' { export function price(sku: string): number; }\n",
    });
    const imports = [
      "import { price as localPrice } from './shop.ts';",
      "import { price as fallbackPrice } from '../shop.ts';",
    ];
    const right = [...imports, 'const local = localPrice(1);', "const other = fallbackPrice('a');"];
    const swapped = [
      ...imports,
      "const local = localPrice('a');",
      'const other = fallbackPrice(1);',
    ];

    expect(problemsOf({ 'docs/a.md': doc(right.join('\n')) }, { root })).toEqual([]);
    expect(problemsOf({ 'docs/a.md': doc(swapped.join('\n')) }, { root })).toEqual([
      expect.stringMatching(/^docs\/a\.md:6: TS2345: .*'string'.*'number'/),
      expect.stringMatching(/^docs\/a\.md:7: TS2345: .*'number'.*'string'/),
    ]);
  });

  it('checks that the cases of a dataset and the task of an eval agree', () => {
    const block = (input) =>
      [
        "import { defineEval } from '@evalmany/core';",
        "import { ask } from './support-bot.js';",
        '',
        'export default defineEval({',
        "  name: 'support',",
        `  dataset: { cases: [{ id: 'a', input: ${input} }] },`,
        '  task: ask,',
        '  scorers: [],',
        '});',
      ].join('\n');

    expect(problemsOf({ 'docs/a.md': doc(block("{ question: 'Which plan?' }")) })).toEqual([]);
    const problems = problemsOf({ 'docs/a.md': doc(block('{ question: 42 }')) });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/a\.md:\d+: TS2\d+: /);
  });

  it('has no dataset that fits every eval: a block that needs one makes its own', () => {
    const problems = problemsOf({ 'docs/a.md': doc('export const cases = dataset;') });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/a\.md:4: TS2(304|552): .*dataset/);
  });
});

// The diagnostic cases launch up to two compiler processes with 300 s each.
describe('docCodeProblems with a compiler that is not TypeScript', {
  timeout: 2 * 300_000 + 120_000,
}, () => {
  /** A compiler: a script that prints `lines` and exits with `code`. */
  const compiler = (name, lines, code) => {
    const dir = scratch('check-doc-code-compiler-');
    const bin = join(dir, `${name}.mjs`);
    writeFileSync(
      bin,
      `console.log(${JSON.stringify(lines.join('\n'))});\nprocess.exit(${code});\n`,
    );
    return { name, label: name, bin };
  };

  const source = { 'docs/a.md': doc('const a = 1;') };

  it('does not label an error that every compiler reports, and labels one that only some report', () => {
    const both = 'error TS2322: reported by both';
    const first = compiler(
      'first',
      [`block-1.ts(1,1): ${both}`, 'block-1.ts(1,2): error TS1: mine'],
      2,
    );
    const second = compiler('second', [`block-1.ts(1,1): ${both}`], 2);

    expect(docCodeProblems({ sources: source, compilers: [first, second] })).toEqual([
      'docs/a.md:4: TS2322: reported by both',
      'docs/a.md:4: TS1: mine [first]',
    ]);
  });

  it('lists the errors in the order of the docs, whichever compiler found them first', () => {
    const late = compiler('late', ['block-2.ts(1,1): error TS2322: in a'], 2);
    const early = compiler('early', ['block-1.ts(1,1): error TS2322: in b'], 2);
    const sources = { 'docs/b.md': doc('const b = 1;'), 'docs/a.md': doc('const a = 1;') };

    expect(docCodeProblems({ sources, compilers: [late, early] })).toEqual([
      'docs/b.md:4: TS2322: in b [early]',
      'docs/a.md:4: TS2322: in a [late]',
    ]);
  });

  it('fails for a compiler that ends without the exit code for errors', () => {
    const crashed = compiler('crashed', [], 7);

    expect(docCodeProblems({ sources: source, compilers: [crashed] })).toEqual([
      'crashed: tsc exited with 7 and named no error: (no output)',
    ]);
  });

  it('does not count the errors of a compiler that crashed after it printed them', () => {
    const crashed = compiler('crashed', ['block-1.ts(1,1): error TS2322: x'], 7);

    expect(docCodeProblems({ sources: source, compilers: [crashed] })).toEqual([
      'crashed: tsc exited with 7, so its errors do not count: block-1.ts(1,1): error TS2322: x',
    ]);
  });
});
