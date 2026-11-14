import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  findBlocks,
  refreshReports,
  renderBlock,
  reportArgs,
  shiftHeadings,
  updateReports,
  withoutSourceLines,
} from '../reports.mjs';
import { scratchFolders } from './helpers.mjs';

const START = '<!-- report:start support-triage -->';
const END = '<!-- report:end -->';

/** A render function with no CLI and no Biome: the content says where the block is. */
const render = (name, depth, file) => `${name} at depth ${depth} in ${file}\n`;

describe('findBlocks', () => {
  const text = [
    '# Title',
    '',
    '## Results',
    '',
    START,
    '',
    'old',
    '',
    '#### a heading of the old content',
    '',
    END,
    '',
    '### Next',
    '',
    '<!-- report:start compare-models -->',
    END,
    '',
  ].join('\n');

  it('gives the name, the line, the depth of the heading above and the offsets of each block', () => {
    const [first, second] = findBlocks(text, 'doc.md');
    expect(first).toMatchObject({ name: 'support-triage', line: 5, depth: 2 });
    expect(text.slice(first.from, first.to)).toBe('\nold\n\n#### a heading of the old content\n\n');
    expect(text.slice(first.end - END.length, first.end)).toBe(END);
    // The heading inside the first block does not count for the second block.
    expect(second).toMatchObject({ name: 'compare-models', line: 15, depth: 3 });
    expect(text.slice(second.from, second.to)).toBe('');
  });

  it('is 1 deep under the title, and before any heading', () => {
    expect(findBlocks(`${START}\n${END}\n`, 'doc.md')[0].depth).toBe(1);
    expect(findBlocks(`# T\n\n${START}\n${END}\n`, 'doc.md')[0].depth).toBe(1);
  });

  it('reads a marker in a fenced code block as an example', () => {
    const fenced = [
      '# Title',
      '',
      '```md',
      '<!-- report:start nope -->',
      '```',
      '',
      '````',
      '```',
      END,
      '````',
      '',
      '~~~',
      END,
      '~~~',
      '',
      START,
      END,
    ].join('\n');
    expect(findBlocks(fenced, 'doc.md').map((block) => block.name)).toEqual(['support-triage']);
  });

  it.each([
    [
      '<!-- report:start nope -->\n<!-- report:end -->',
      'doc.md:1: unknown report "nope" (known: support-triage, compare-models, compare-models-routing, config-from-db)',
    ],
    [START, 'doc.md:1: report "support-triage" has no report:end'],
    [END, 'doc.md:1: report:end has no report:start'],
    [
      `${START}\n<!-- report:start compare-models -->`,
      'doc.md:2: report:start inside the block of line 1',
    ],
    [`${START}\n<!-- report:end support-triage -->`, 'doc.md:2: report:end takes no name'],
    ['<!-- report:start -->', 'doc.md:1: report:start needs a report name'],
    ['<!-- report: start support-triage -->', 'doc.md:1: this is not a valid report marker'],
    [`${START} trailing words`, 'doc.md:1: this is not a valid report marker'],
  ])('throws for %j', (input, message) => {
    expect(() => findBlocks(input, 'doc.md')).toThrow(new Error(message));
  });
});

describe('shiftHeadings', () => {
  it('moves each heading down and leaves other lines alone', () => {
    expect(shiftHeadings('## a\n\ntext\n#hashtag\n### b\n', 1)).toBe(
      '### a\n\ntext\n#hashtag\n#### b\n',
    );
  });

  it('throws when a heading would go below level 6', () => {
    expect(() => shiftHeadings('##### a\n', 2)).toThrow(
      new RangeError('the heading "#####" cannot move 2 down'),
    );
  });
});

describe('renderBlock', () => {
  it('writes the command and the output, formatted as Biome formats the file', () => {
    const output = [
      '## trialkit report',
      '',
      '1 eval.',
      '',
      '### e',
      '',
      '| Series | Runs |',
      '| :-- | --: |',
      '| a | 2 |',
      '| longer name | 10 |',
      '',
      'No flips.',
      '',
      'Source JSONL for run 1: a/b.1.jsonl',
      '',
      'Source JSONL for run 2: a/b.2.jsonl',
      '',
    ].join('\n');
    expect(renderBlock('support-triage', 3, 'docs/x.md', output)).toBe(
      [
        '<!-- Written by pnpm docs:reports from examples/support-triage/history-sample. Do not edit it: change the history. -->',
        '',
        'The output of `trialkit report examples/support-triage/history-sample --by model,prompt --format markdown`, without its `Source JSONL` lines:',
        '',
        '#### trialkit report',
        '',
        '1 eval.',
        '',
        '##### e',
        '',
        '| Series      | Runs |',
        '| :---------- | ---: |',
        '| a           |    2 |',
        '| longer name |   10 |',
        '',
        'No flips.',
        '',
      ].join('\n'),
    );
  });
});

describe('withoutSourceLines', () => {
  it('drops each line that names the file of a run, with the blank line after it', () => {
    const text =
      'No flips.\n\nSource JSONL for run a-1: dir/a.jsonl\n\nSource JSONL for run b-2: dir/b.jsonl\n\n##### next\n';
    expect(withoutSourceLines(text)).toBe('No flips.\n\n##### next\n');
  });

  it('leaves a sentence that only mentions the source', () => {
    const text = '132 report line(s) omitted; see source JSONL.\n';
    expect(withoutSourceLines(text)).toBe(text);
  });
});

describe('reportArgs', () => {
  it('names the history and the labels, and asks for Markdown or not', () => {
    expect(reportArgs('support-triage', 'markdown')).toEqual([
      'report',
      'examples/support-triage/history-sample',
      '--by',
      'model,prompt',
      '--format',
      'markdown',
    ]);
    expect(reportArgs('compare-models', 'html')).toEqual([
      'report',
      'examples/compare-models/history/compare-classify',
      '--by',
      'model',
    ]);
  });
});

describe('updateReports', () => {
  const doc = ['# Title', '', '## Results', '', START, 'old', END, '', 'After.', ''].join('\n');

  it('makes the content of each block again and keeps the rest of the text', () => {
    const { text, stale } = updateReports(doc, 'doc.md', render);
    expect(text).toBe(
      [
        '# Title',
        '',
        '## Results',
        '',
        START,
        '',
        'support-triage at depth 2 in doc.md',
        '',
        END,
        '',
        'After.',
        '',
      ].join('\n'),
    );
    expect(stale.map((block) => block.line)).toEqual([5]);
  });

  it('finds nothing stale in text that it made', () => {
    const { text } = updateReports(doc, 'doc.md', render);
    expect(updateReports(text, 'doc.md', render).stale).toEqual([]);
  });

  it('does not change a text without blocks', () => {
    const plain = '# T\n\nNo block here: <!-- report:start in a sentence -->\n';
    expect(updateReports(plain, 'doc.md', render)).toEqual({ text: plain, blocks: [], stale: [] });
  });
});

describe('refreshReports', () => {
  const scratch = scratchFolders();
  let root;
  beforeEach(() => {
    root = scratch('trialkit-reports-');
  });

  const write = (file, text) => writeFileSync(join(root, file), text);
  const read = (file) => readFileSync(join(root, file), 'utf8');

  it('lists the blocks that are out of date, and with write it writes them', () => {
    write('a.md', `# A\n\n${START}\n${END}\n`);
    write(
      'b.md',
      '# B\n\n<!-- report:start compare-models -->\n<!-- report:end -->\n\n<!-- report:start compare-models-routing -->\n<!-- report:end -->\n\n<!-- report:start config-from-db -->\n<!-- report:end -->\n',
    );
    write('c.md', '# C\n\nNo block.\n');
    const files = ['a.md', 'b.md', 'c.md'];

    const check = refreshReports({ root, files, render });
    expect(check).toEqual({
      stale: [
        'a.md:3: report "support-triage"',
        'b.md:3: report "compare-models"',
        'b.md:6: report "compare-models-routing"',
        'b.md:9: report "config-from-db"',
      ],
      problems: [],
    });
    expect(read('a.md')).toBe(`# A\n\n${START}\n${END}\n`);

    refreshReports({ root, files, render, write: true });
    expect(read('a.md')).toContain('support-triage at depth 1 in a.md');
    expect(read('b.md')).toContain('compare-models at depth 1 in b.md');
    expect(read('b.md')).toContain('compare-models-routing at depth 1 in b.md');
    expect(read('b.md')).toContain('config-from-db at depth 1 in b.md');
    expect(read('c.md')).toBe('# C\n\nNo block.\n');
    expect(refreshReports({ root, files, render })).toEqual({ stale: [], problems: [] });
  });

  it('reports a marker that is not valid, and a report that no file shows', () => {
    write('a.md', `# A\n\n${START}\n${END}\n`);
    write('bad.md', '# Bad\n\n<!-- report:start nope -->\n');
    const { problems } = refreshReports({ root, files: ['a.md', 'bad.md'], render });
    expect(problems).toEqual([
      'bad.md:3: unknown report "nope" (known: support-triage, compare-models, compare-models-routing, config-from-db)',
      'scripts/reports.mjs: no file shows the report "compare-models"',
      'scripts/reports.mjs: no file shows the report "compare-models-routing"',
      'scripts/reports.mjs: no file shows the report "config-from-db"',
    ]);
  });
});
