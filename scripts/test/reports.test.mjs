import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  findBlocks,
  REPORTS,
  refreshReports,
  renderBlock,
  reportArgs,
  runReport,
  shiftHeadings,
  updateReports,
  withoutSourceLines,
} from '../reports.mjs';
import { scratchFolders } from './helpers.mjs';

const START = '<!-- report:start support-triage -->';
const END = '<!-- report:end -->';
const known = Object.keys(REPORTS).join(', ');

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
      `doc.md:1: unknown report "nope" (known: ${known})`,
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

  it('keeps a comparison comment complete and names both histories', () => {
    const output = '## trialkit compare\n\nTotal coverage: 3 of 3 baseline cases compared.\n';
    const block = renderBlock('pr-regression', 3, 'docs/x.md', output);
    expect(block).toContain(
      'from examples/history/outcomes/base and examples/history/outcomes/regression.',
    );
    expect(block).toContain(
      'trialkit compare examples/history/outcomes/base examples/history/outcomes/regression --by model --format markdown --fail-on-regression',
    );
    expect(block).toContain(
      '#### trialkit compare\n\nTotal coverage: 3 of 3 baseline cases compared.',
    );
    expect(block).not.toContain('without its `Source JSONL` lines');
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

  it('compares base and head histories and rejects HTML for a comparison', () => {
    expect(reportArgs('pr-regression', 'markdown')).toEqual([
      'compare',
      'examples/history/outcomes/base',
      'examples/history/outcomes/regression',
      '--by',
      'model',
      '--format',
      'markdown',
      '--fail-on-regression',
    ]);
    expect(() => reportArgs('pr-regression', 'html')).toThrow('has no HTML format');
  });

  it('pins the named live and config histories instead of selecting a newer run', () => {
    expect(reportArgs('compare-models-live', 'markdown')).toEqual([
      'compare',
      'examples/compare-models/history/compare-classify/z-ai-glm-5.3-flash/compare-classify.22dda106-96fa-4aae-a9d9-7a511a9088a0.jsonl',
      'examples/compare-models/history/compare-classify/inclusionai-ling-3.0-flash/compare-classify.228174ab-dead-47ac-9b6a-153dab3347f0.jsonl',
      '--by=',
      '--format',
      'markdown',
      '--fail-on-regression',
    ]);
    expect(reportArgs('config-from-db-promotion', 'markdown')).toEqual([
      'compare',
      'examples/config-from-db/history/ticket-category.e81bb33f-e10b-45ed-b49e-3da2bb2d39c5.jsonl',
      'examples/config-from-db/history/ticket-category.f6552169-59ac-4fa4-ba1b-5d2e6f4b6c04.jsonl',
      '--by',
      'config',
      '--base-config',
      'sha256:e45aace9b6d9',
      '--head-config',
      'sha256:3224dc6fbb33',
      '--format',
      'markdown',
      '--fail-on-regression',
    ]);
  });
});

describe('runReport comparisons', () => {
  const scratch = scratchFolders();

  const headHistory = (model) => {
    const file = join(scratch('trialkit-doc-head-'), 'head.jsonl');
    const events = readFileSync(
      new URL('../../examples/history/outcomes/base/pr-outcomes-base.jsonl', import.meta.url),
      'utf8',
    )
      .trim()
      .split('\n')
      .map((line) => {
        const event = JSON.parse(line);
        return {
          ...event,
          runId: 'generated-head',
          ...(event.type === 'RunStarted' && { labels: { model } }),
        };
      });
    writeFileSync(file, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    return file;
  };

  it.each([
    ['pr-regression', 'quality regression', null],
    ['pr-provider-outage', 'errors (infrastructure), coverage', 'HTTP 503'],
    ['pr-replay-miss', 'errors (infrastructure), coverage', 'No recording matches'],
  ])('returns the complete Markdown when %s fails the gate', (name, category, message) => {
    const markdown = runReport(name);
    expect(markdown).toMatch(/^## trialkit compare\n\nTotal coverage:/);
    expect(markdown).toContain(`Gate failed: ${category}.`);
    if (message) {
      expect(markdown).toContain('| case login | infrastructure:');
      expect(markdown).toContain(`HTTP ${name === 'pr-provider-outage' ? '503' : '404'}`);
      expect(markdown).toContain(message);
    }
    expect(markdown).not.toContain('Descriptive pooled pass rates');
    expect(markdown).toContain('Paired mean case trial pass rate');
    expect(markdown).toMatch(/\(\d cases, \d trials\)/);
  });

  it('reports the paired live interval with cases and trials on each side', () => {
    const markdown = runReport('compare-models-live');
    expect(markdown).toContain(
      '94.4% (12 cases, 36 trials) | 97.2% (12 cases, 36 trials) | +2.8 pp (-15.0 to +19.8)',
    );
  });

  it('keeps the blocked promotion and explains why Fisher p-values are descriptive', () => {
    const markdown = runReport('config-from-db-promotion');
    expect(markdown).toContain(
      'Gate failed: quality regression. 2 cases tagged regression changed from pass to fail (crash-and-charge, feature-and-login).',
    );
    expect(markdown).toContain(
      'conditional on fixed counts and exchangeable trials under the null',
    );
    expect(markdown).toContain('Descriptive only, not a gate');
  });

  it('writes a completed comparison to the requested output file', () => {
    const out = join(scratch('trialkit-doc-comment-'), 'comparison.md');
    expect(runReport('pr-regression', { out })).toBe('');
    expect(readFileSync(out, 'utf8')).toMatch(/^## trialkit compare\n\nTotal coverage:/);
  });

  it('accepts a failed JSON comparison that compared cases', () => {
    const comparison = JSON.parse(runReport('pr-regression', { format: 'json' }));
    expect(comparison.failed).toBe(true);
    expect(comparison.coverage.compared).toBe(3);
  });

  it.each(['markdown', 'json'])('rejects valid but unmatched histories in %s', (format) => {
    const report = REPORTS['pr-regression'];
    const originalHead = report.head;
    const head = headHistory('local:unmatched-model');
    try {
      report.head = head;
      expect(() => runReport('pr-regression', { format })).toThrow('trialkit: gate failed');
    } finally {
      report.head = originalHead;
    }
  });

  it('still returns a passing comparison', () => {
    const report = REPORTS['pr-regression'];
    const head = report.head;
    try {
      report.head = headHistory('local:fake-model');
      const comparison = JSON.parse(runReport('pr-regression', { format: 'json' }));
      expect(comparison.failed).toBe(false);
      expect(comparison.coverage.compared).toBe(3);
    } finally {
      report.head = head;
    }
  });

  it('does not treat a CLI startup failure as a generated comparison', () => {
    const report = REPORTS['pr-regression'];
    const head = report.head;
    try {
      report.head = 'examples/history/outcomes/no-such-history';
      expect(() => runReport('pr-regression')).toThrow('the report "pr-regression" failed');
    } finally {
      report.head = head;
    }
  });
});

describe('reviewer outcome summary', () => {
  // The guide holds the summary table; the generated comments live on the evidence page.
  const source = readFileSync(new URL('../../docs/guide.md', import.meta.url), 'utf8');
  const OUTCOMES = 'examples/history/outcomes/README.md';
  const page = readFileSync(new URL(`../../${OUTCOMES}`, import.meta.url), 'utf8');
  const blocks = findBlocks(page, OUTCOMES);

  it.each([
    {
      outcome: 'Regression',
      report: 'pr-regression',
      evidence: 'Tagged `refund`: pass to fail.',
      recorded: ['refund', 'fail (0/3)', 'case tagged regression changed from pass to fail'],
      next: 'Fix or justify; do not re-run hoping for green.',
    },
    {
      outcome: 'Provider outage',
      report: 'pr-provider-outage',
      evidence: 'HTTP 503 from the provider.',
      recorded: ['HTTP 503', 'Provider unavailable', 'case login'],
      next: 'Re-run when the provider is back.',
    },
    {
      outcome: 'Replay miss after a prompt edit',
      report: 'pr-replay-miss',
      evidence: 'HTTP 404: no matching recording; inputs unchanged.',
      recorded: [
        'HTTP 404',
        'No recording matches',
        '0 input changed',
        'Config that differs: loginPrompt',
      ],
      next: 'A person records the new request, commits the cassette and compares again.',
    },
  ])(
    'keeps $outcome consistent with its generated comment',
    ({ outcome, report, evidence, recorded, next }) => {
      const row = source.split('\n').find((line) => line.startsWith(`| ${outcome} `));
      expect(row).toBeDefined();
      const cells = row
        .split('|')
        .slice(1, -1)
        .map((cell) => cell.trim());
      expect(cells).toHaveLength(4);
      expect(cells[2]).toBe(evidence);
      expect(cells[3]).toBe(next);
      const block = blocks.find(({ name }) => name === report);
      expect(block).toBeDefined();
      const comment = page.slice(block.from, block.to);
      expect(comment).toContain(`Gate failed: ${cells[1].replaceAll('`', '')}.`);
      for (const text of recorded) expect(comment).toContain(text);
    },
  );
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
      '# B\n\n' +
        Object.keys(REPORTS)
          .filter((name) => name !== 'support-triage')
          .map((name) => `<!-- report:start ${name} -->\n${END}\n`)
          .join('\n'),
    );
    write('c.md', '# C\n\nNo block.\n');
    const files = ['a.md', 'b.md', 'c.md'];

    const check = refreshReports({ root, files, render });
    expect(check).toEqual({
      stale: [
        'a.md:3: report "support-triage"',
        ...Object.keys(REPORTS)
          .filter((name) => name !== 'support-triage')
          .map((name, index) => `b.md:${3 + index * 3}: report "${name}"`),
      ],
      problems: [],
    });
    expect(read('a.md')).toBe(`# A\n\n${START}\n${END}\n`);

    refreshReports({ root, files, render, write: true });
    expect(read('a.md')).toContain('support-triage at depth 1 in a.md');
    for (const reportName of Object.keys(REPORTS).filter((name) => name !== 'support-triage')) {
      expect(read('b.md')).toContain(`${reportName} at depth 1 in b.md`);
    }
    expect(read('c.md')).toBe('# C\n\nNo block.\n');
    expect(refreshReports({ root, files, render })).toEqual({ stale: [], problems: [] });
  });

  it('reports a marker that is not valid, and a report that no file shows', () => {
    write('a.md', `# A\n\n${START}\n${END}\n`);
    write('bad.md', '# Bad\n\n<!-- report:start nope -->\n');
    const { problems } = refreshReports({ root, files: ['a.md', 'bad.md'], render });
    expect(problems).toEqual([
      `bad.md:3: unknown report "nope" (known: ${known})`,
      ...Object.keys(REPORTS)
        .filter((name) => name !== 'support-triage')
        .map((name) => `scripts/reports.mjs: no file shows the report "${name}"`),
    ]);
  });
});
