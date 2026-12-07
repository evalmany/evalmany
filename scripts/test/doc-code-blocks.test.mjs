import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  codeBlocks,
  keptBlocks,
  listDocs,
  placeOf,
  referenceDocs,
  writeBlocks,
} from '../doc-code-blocks.mjs';
import { scratchFolders, writeFiles } from './helpers.mjs';

// The rules that the check of the TypeScript blocks and the check of the Python blocks share. Each
// one gets a doc or a folder that breaks it.

const scratch = scratchFolders();

const TYPESCRIPT = ['ts', 'typescript'];

describe('codeBlocks', () => {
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
    '',
    '<!-- not type-checked: stale, a paragraph came after it -->',
    '',
    'A paragraph between the comment and the block.',
    '',
    '```ts',
    'const e = 5;',
    '```',
  ].join('\n');

  it('gives the line of the fence, the code and the reason to leave a block out', () => {
    expect(codeBlocks(text, TYPESCRIPT)).toEqual([
      { line: 3, code: 'const a = 1;', reason: undefined },
      { line: 11, code: 'const b = 2;', reason: undefined },
      { line: 17, code: 'const c = 3;', reason: undefined },
      { line: 22, code: 'another.tool();', reason: 'the API of another tool' },
      { line: 27, code: 'const d = 4;', reason: undefined },
      { line: 35, code: 'const e = 5;', reason: undefined },
    ]);
  });

  it('reads the blocks of the language that it is asked for, with the same comment', () => {
    const python = [
      '# Doc',
      '',
      '```python',
      'a = 1',
      '```',
      '',
      '```ts',
      'const b = 2;',
      '```',
      '',
      '<!-- not type-checked: a fragment -->',
      '```py',
      'b = 2',
      '```',
    ].join('\n');

    expect(codeBlocks(python, ['python', 'py'])).toEqual([
      { line: 3, code: 'a = 1', reason: undefined },
      { line: 12, code: 'b = 2', reason: 'a fragment' },
    ]);
  });
});

describe('listDocs', () => {
  it('lists the files, then the README of each folder that has one, in the order of the names', () => {
    const root = scratch('doc-code-blocks-docs-');
    writeFiles(root, {
      'packages/b/README.md': '# b\n',
      'packages/a/README.md': '# a\n',
      'packages/c/package.json': '{}',
      'packages/AGENTS.md': 'Rules.\n',
    });

    expect(
      listDocs(root, { files: ['README.md', 'docs/guide.md'], readmes: ['packages'] }),
    ).toEqual(['README.md', 'docs/guide.md', 'packages/a/README.md', 'packages/b/README.md']);
  });

  it('lists the Markdown files of a folder, but not its rules for agents or its subfolders', () => {
    const root = scratch('doc-code-blocks-markdown-');
    writeFiles(root, {
      'spec/b.md': '# b\n',
      'spec/a.md': '# a\n',
      'spec/AGENTS.md': 'Rules.\n',
      'spec/CLAUDE.md': '@AGENTS.md\n',
      'spec/schema.json': '{}',
      'spec/templates/README.md': '# templates\n',
      'examples/demo/README.md': '# demo\n',
    });

    expect(
      listDocs(root, { files: ['README.md'], markdown: ['spec'], readmes: ['examples'] }),
    ).toEqual(['README.md', 'spec/a.md', 'spec/b.md', 'examples/demo/README.md']);
  });
});

describe('referenceDocs', () => {
  it('picks the contracts of spec/ and the READMEs of the examples', () => {
    const docs = ['README.md', 'docs/design.md', 'spec/a.md', 'examples/demo/README.md'];

    expect(referenceDocs(docs)).toEqual(['spec/a.md', 'examples/demo/README.md']);
  });
});

describe('keptBlocks', () => {
  /** A block, then a blank line; `reason` puts the comment that leaves it out above it. */
  const fence = (language, code, reason) =>
    `${reason ? `<!-- not type-checked: ${reason} -->\n` : ''}\`\`\`${language}\n${code}\n\`\`\`\n\n`;
  const keep = (sources, optional = []) =>
    keptBlocks({
      sources,
      languages: ['lang'],
      label: 'Lang',
      optional,
      fileName: (number) => `block-${number}.txt`,
    });

  it('numbers the blocks that it keeps across the docs, and names their doc and fence', () => {
    const sources = {
      'docs/a.md': `# A\n\n${fence('lang', 'one')}${fence('lang', 'two', 'a fragment')}`,
      'docs/b.md': `${fence('other', 'no')}${fence('lang', 'three')}`,
    };

    expect(keep(sources)).toEqual({
      kept: [
        { name: 'block-1.txt', doc: 'docs/a.md', fence: 3, code: 'one' },
        { name: 'block-2.txt', doc: 'docs/b.md', fence: 5, code: 'three' },
      ],
      problems: [],
    });
  });

  it('fails for a doc with no block, so that the check never passes on nothing', () => {
    expect(keep({ 'docs/a.md': '# A\n\nNo code.\n' }).problems).toEqual([
      'docs/a.md: found no Lang block to check',
    ]);
  });

  it('fails for a doc whose blocks are all left out, so that opting out cannot empty the check', () => {
    expect(keep({ 'docs/a.md': fence('lang', 'one', 'a fragment') }).problems).toEqual([
      'docs/a.md: found no Lang block to check',
    ]);
  });

  it('lets only an optional doc have no block, and keeps the blocks that it has', () => {
    const sources = {
      'docs/design.md': '# Design\n\nNo code.\n',
      'docs/guide.md': '# Guide\n\nNo code.\n',
      'docs/notes.md': `# Notes\n\n${fence('lang', 'one')}`,
    };

    const { kept, problems } = keep(sources, ['docs/design.md', 'docs/notes.md']);

    expect(problems).toEqual(['docs/guide.md: found no Lang block to check']);
    expect(kept.map(({ doc }) => doc)).toEqual(['docs/notes.md']);
  });

  it('lets an optional doc leave all its blocks out', () => {
    const sources = { 'docs/design.md': fence('lang', 'one', 'a fragment') };

    expect(keep(sources, ['docs/design.md'])).toEqual({ kept: [], problems: [] });
  });
});

describe('writeBlocks', () => {
  it('writes the text that the callback makes of each block, in the file of the block', () => {
    const dir = scratch('doc-code-blocks-write-');
    const blocks = [
      { name: 'one.txt', doc: 'docs/a.md', fence: 3, code: 'a' },
      { name: 'two.txt', doc: 'docs/a.md', fence: 8, code: 'b' },
    ];

    writeBlocks(dir, blocks, ({ code }) => `<${code}>`);

    expect(
      Object.fromEntries(blocks.map(({ name }) => [name, readFileSync(join(dir, name), 'utf8')])),
    ).toEqual({ 'one.txt': '<a>', 'two.txt': '<b>' });
  });
});

describe('placeOf', () => {
  const blocks = [
    { name: 'block-1.ts', doc: 'docs/a.md', fence: 3, code: '' },
    { name: 'block-2.ts', doc: 'docs/b.md', fence: 10, code: '' },
  ];
  const docs = ['docs/a.md', 'docs/b.md'];

  it('names the doc and the line of a line of a block, and ranks by doc and then by line', () => {
    const first = placeOf('block-1.ts', 2, blocks, docs);
    const later = placeOf('block-1.ts', 9, blocks, docs);
    const next = placeOf('block-2.ts', 1, blocks, docs);

    expect([first.where, later.where, next.where]).toEqual([
      'docs/a.md:5',
      'docs/a.md:12',
      'docs/b.md:11',
    ]);
    expect(first.rank).toBeLessThan(later.rank);
    expect(later.rank).toBeLessThan(next.rank);
  });

  it('gives nothing for a file that is not a block', () => {
    expect(placeOf('prelude.d.ts', 4, blocks, docs)).toBeUndefined();
  });
});
