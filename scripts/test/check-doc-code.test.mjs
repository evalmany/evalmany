import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { docCodeProblems, typeScriptBlocks } from '../check-doc-code.mjs';
import { findCompilers } from '../install-test.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

// Each rule of `check-doc-code.mjs` gets a doc that breaks it. A rule that stops matching would
// otherwise show only when a real doc went wrong. The checks that need a compiler use the built
// packages of this repository (`pnpm build` runs before `pnpm test`).

const scratch = scratchFolders();

/** A Markdown text: the lines, then a TypeScript block of `code` (the fence is on line 3). */
const doc = (code) => `# Doc\n\n\`\`\`ts\n${code}\n\`\`\`\n`;

/** Only the TypeScript 7 compiler, which takes a fraction of a second. */
const native = findCompilers().filter((compiler) => compiler.name === 'typescript');
/** The lowest TypeScript that trialkit supports. It reads a file with no import as a script. */
const lowest = findCompilers().filter((compiler) => compiler.name === 'typescript-5.4');

const problemsOf = (sources, options = {}) =>
  docCodeProblems({ sources, compilers: native, ...options });

describe('typeScriptBlocks', () => {
  const text = [
    '# Doc',
    '',
    '```ts',
    'const a = 1;',
    '```',
    '',
    '```python',
    'a = 1',
    '```',
    '',
    '```typescript',
    'const b = 2;',
    '```',
    '',
    '- A list item:',
    '',
    '  ```ts',
    '  const c = 3;',
    '  ```',
    '',
    '<!-- not type-checked: the API of another tool -->',
    '```ts',
    'another.tool();',
    '```',
    '',
    '<!-- a comment with no reason -->',
    '```ts',
    'const d = 4;',
    '```',
  ].join('\n');

  it('gives the line of the fence, the code and the reason to leave a block out', () => {
    expect(typeScriptBlocks(text)).toEqual([
      { line: 3, code: 'const a = 1;', reason: undefined },
      { line: 11, code: 'const b = 2;', reason: undefined },
      { line: 17, code: 'const c = 3;', reason: undefined },
      { line: 22, code: 'another.tool();', reason: 'the API of another tool' },
      { line: 27, code: 'const d = 4;', reason: undefined },
    ]);
  });
});

describe('docCodeProblems', () => {
  it('finds nothing in a doc whose code compiles against the built packages', () => {
    const code = [
      "import { defineEval } from '@trialkit/core';",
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
    const problems = problemsOf({ 'docs/a.md': doc("import { nothing } from '@trialkit/core';") });

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^docs\/a\.md:4: TS\d+: .*nothing/);
  });

  it('maps a package that the root of the repository does not link, and its subpaths', () => {
    const code = [
      "import { describeEval } from '@trialkit/vitest';",
      "import { readYamlCases } from '@trialkit/cases/yaml';",
      'export const both = [describeEval, readYamlCases];',
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': doc(code) })).toEqual([]);
  });

  it('lets a doc use the names of the prelude, and no other', () => {
    const code = ['export const a = client;', 'export const b = missing;'].join('\n');

    expect(problemsOf({ 'docs/a.md': doc(code) })).toEqual([
      "docs/a.md:5: TS2304: Cannot find name 'missing'. (a name of the reader's app goes in scripts/doc-code-prelude.d.ts)",
    ]);
  });

  it('lets a doc import a module of the app that the prelude declares, and no other', () => {
    const code = [
      "import { classify } from './classify.ts';",
      "import { nothing } from './nothing.ts';",
      'export const a = [classify, nothing];',
    ].join('\n');

    expect(problemsOf({ 'docs/a.md': doc(code) })).toEqual([
      "docs/a.md:5: TS2307: Cannot find module './nothing.ts' or its corresponding type declarations. (a name of the reader's app goes in scripts/doc-code-prelude.d.ts)",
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

  it('asks for the build when a package has no declaration file', () => {
    const root = scratch('check-doc-code-');
    writeFiles(root, {
      'packages/core/package.json': JSON.stringify({
        name: '@trialkit/core',
        exports: { '.': { import: { types: './dist/esm/index.d.ts' } } },
      }),
    });

    expect(problemsOf({ 'docs/a.md': doc('const a = 1;') }, { root })).toEqual([
      'packages/core/dist/esm/index.d.ts is missing: run pnpm build',
    ]);
  });
});

describe('docCodeProblems with a compiler that is not TypeScript', () => {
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
