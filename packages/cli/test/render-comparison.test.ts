import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type Comparison,
  compareRuns,
  type History,
  readHistory,
  renderComparison,
} from '../src/index.js';
import { type Scenario, withClock, writeScenario } from './compare-history.js';
import { evalOf, useFixtures } from './helpers.js';
import { record } from './history.js';

let dir: string;
let scenario: Scenario;
let base: History;
let head: History;
let comparison: Comparison;

useFixtures('trialkit-render-comparison-', async (made) => {
  dir = made;
  scenario = await writeScenario(dir);
  base = await readHistory([scenario.base]);
  head = await readHistory([scenario.head]);
  comparison = compareRuns(base.runs, head.runs);
});

describe('renderComparison', () => {
  it('writes Markdown headings and ordered tables for a pull request', () => {
    const text = renderComparison(comparison, 'markdown');
    expect(text.startsWith('## trialkit compare\n')).toBe(true);
    const headings = [...text.matchAll(/^### (.+)$/gm)].map((match) => match[1]);
    expect(headings).toEqual([
      'classify · openai:gpt-5.2',
      'extract · m',
      'stable · m',
      'Not compared',
    ]);
    expect(text).toContain('| Case | Base | Head | Kind |\n| :-- | :-- | :-- | :-- |');
    const rows = text.split('\n').filter((line) => /^\| [bcd] \|/.test(line));
    expect(rows.map((line) => line.split('|')[1]?.trim())).toEqual(['b', 'c', 'd']);
    expect(rows.map((line) => line.split('|')[4]?.trim())).toEqual([
      'regression (p = 0.200)',
      'errored',
      'improvement',
    ]);
    expect(text).toContain('| Scope | Base | Head | Change (95% CI) |');
    expect(text).toContain(scenario.ids.classifyBase);
    expect(text).toContain(scenario.ids.classifyHead);
    expect(comparison.evals.map(({ name, failure }) => [name, failure !== null])).toEqual([
      ['classify', true],
      ['extract', true],
      ['stable', false],
    ]);
    expect(comparison.notCompared.map(({ name, head: state }) => [name, state])).toEqual([
      ['broken', 'incomplete'],
      ['summarize', 'none'],
      ['triage', 'completed'],
    ]);
  });

  it('writes plain text with aligned columns and no Markdown', () => {
    const text = renderComparison(comparison);
    expect(renderComparison(comparison, 'text')).toBe(text);
    const [title, underline] = text.split('\n', 2);
    expect(title).toBe('trialkit compare');
    expect(underline).toBe('='.repeat(title?.length ?? 0));
    expect(text).toContain('\nclassify · openai:gpt-5.2\n');
    expect(text).toContain(
      'Gate failed: quality regression, errors (infrastructure). 1 case tagged regression changed from pass to fail (b); 1 case ended in error in head (c).',
    );
    expect(text).toMatch(/^b\s+pass \(3\/3\)\s+fail \(1\/3\)\s+regression \(p = 0\.200\)$/m);
    expect(text).toMatch(/^c\s+pass \(2\/3\)\s+error \(0\/0, 1 error\)\s+errored$/m);
    expect(text).toMatch(
      /^Tag billing\s+100\.0% \(2 cases, 6 trials\)\s+66\.7% \(2 cases, 6 trials\)\s+-33\.3 pp /m,
    );
    expect(text).toContain('- triage · m: no run in base');
    expect(text).not.toMatch(/[|\\#]/);
    expect(text.endsWith('\n')).toBe(true);
  });

  it('writes the series of an eval without a `by` label as the eval alone', () => {
    const text = renderComparison(compareRuns(base.runs, head.runs, { by: [] }), 'markdown');
    expect(text).toContain('\n### classify\n');
    expect(text).toContain('Runs are paired by eval name.');
    expect(text).toContain('- summarize: gate failed: coverage; no run in head\n');
    const two = renderComparison(
      compareRuns(base.runs, head.runs, { by: ['model', 'prompt'] }),
      'markdown',
    );
    expect(two).toContain('Runs are paired by eval name and by the labels model, prompt.');
  });

  it('escapes case ids, tags and eval names in Markdown', async () => {
    const steps = {
      'case_<1>': ['pass', 'pass', 'pass'],
      'x|y': ['pass', 'pass', 'pass'],
    } as const;
    const tags = { 'case_<1>': ['v_1|x'], 'x|y': ['v_1|x'] };
    const evalName = 'esc_eval <1>';
    const [from, to] = await withClock(async () => [
      await record(join(dir, 'esc-base'), {
        time: '2026-10-02T10:00:00.000Z',
        labels: {},
        script: steps,
        tags,
        evalName,
      }),
      await record(join(dir, 'esc-head'), {
        time: '2026-10-03T10:00:00.000Z',
        labels: {},
        script: { ...steps, 'case_<1>': ['fail', 'fail', 'fail'] },
        tags,
        evalName,
      }),
    ]);
    expect(from).not.toBe(to);
    // The tag that the rule covers has characters that Markdown reads as syntax.
    const result = compareRuns(
      (await readHistory([join(dir, 'esc-base')])).runs,
      (await readHistory([join(dir, 'esc-head')])).runs,
      { gateFlips: ['v_1|x'] },
    );
    const text = renderComparison(result, 'markdown');
    expect(text).toContain('### esc\\_eval \\<1\\>');
    expect(text).toContain('| case\\_\\<1\\> | pass (3/3) | fail (0/3) | regression (p = 0.050) |');
    expect(text).toContain(
      'Gate failed: quality regression. 1 case tagged v\\_1\\|x changed from pass to fail (case\\_\\<1\\>)',
    );
    const tagRow = text.split('\n').find((line) => line.startsWith('| Tag '));
    expect(tagRow).toMatch(/^\| Tag v\\_1\\\|x \|/);
    // Every row of a table has the same number of cells, so no cell added a column.
    const cells = (line: string) => line.replace(/\\\|/g, '').split('|').length;
    expect(cells(tagRow ?? '')).toBe(cells('| Scope | Base | Head | Change (95% CI) |'));
    expect(renderComparison(result)).toContain('Tag v_1|x');
  });

  it('shows at most 20 flips and 5 case ids, and counts the rest', async () => {
    const many = (prefix: string, count: number, step: 'pass' | 'fail') =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          `${prefix}${String(i + 1).padStart(2, '0')}`,
          [step, step, step],
        ]),
      );
    await withClock(async () => {
      await record(join(dir, 'many-base'), {
        time: '2026-10-02T10:00:00.000Z',
        labels: {},
        script: many('m', 25, 'pass'),
        evalName: 'many',
      });
      await record(join(dir, 'many-head'), {
        time: '2026-10-03T10:00:00.000Z',
        labels: {},
        script: { ...many('m', 25, 'fail'), ...many('n', 8, 'pass') },
        evalName: 'many',
      });
    });
    const result = compareRuns(
      (await readHistory([join(dir, 'many-base')])).runs,
      (await readHistory([join(dir, 'many-head')])).runs,
      { gateFlips: 'all' },
    );
    expect(evalOf('many', result).flips).toHaveLength(25);
    const text = renderComparison(result, 'markdown');
    expect(text).toContain('25 cases changed outcome');
    expect(text).toContain('| m20 | pass (3/3) | fail (0/3) | regression (p = 0.050) |');
    expect(text).not.toContain('| m21 |');
    expect(text).toContain('| … 5 more |  |  |  |');
    expect(text).toContain('Cases in the head run only: n01, n02, n03, n04, n05, … 3 more.');
  });

  it.each([
    ['none', 'regression', true],
    ['all', 'flipped', false],
  ] as const)(
    'uses gate coverage rather than the display kind: %s',
    async (gateFlips, kind, showNote) => {
      const root = new URL('../../../spec/fixtures/cli/histories/flip-notes/', import.meta.url);
      const before = await readHistory([fileURLToPath(new URL('base.jsonl', root))]);
      const after = await readHistory([fileURLToPath(new URL('head.jsonl', root))]);
      const model = compareRuns(before.runs, after.runs, { gateFlips });
      const flip = model.evals[0]?.flips[0];
      if (!flip) throw new Error('tagged-flip fixture has no flipped case');
      flip.kind = kind;
      for (const format of ['text', 'markdown'] as const) {
        expect(
          renderComparison(model, format).includes(
            'A flip that no --gate-flips tag covers does not fail the gate.',
          ),
        ).toBe(showNote);
      }
    },
  );

  it('says so when nothing can be compared', () => {
    const empty = renderComparison(compareRuns([], head.runs), 'markdown');
    expect(empty).toContain(
      'Nothing was compared: no eval has a completed run in both base and head with a case that passed or failed in both runs.',
    );
    expect(empty).toContain('- triage · m: no run in base');
  });

  it('rejects a format that it cannot write', () => {
    expect(() => renderComparison(comparison, 'json' as never)).toThrow(
      'renderComparison: format must be "text" or "markdown", got "json"',
    );
  });
});
