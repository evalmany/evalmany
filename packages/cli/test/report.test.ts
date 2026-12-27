import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { wilson } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import {
  type History,
  type HistoryRun,
  type HistorySummary,
  readHistory,
  renderReport,
  summarizeHistory,
} from '../src/index.js';
import type { SeriesSummary } from '../src/model/types.js';
import type { CaseRecord } from '../src/read/types.js';
import { runOf, useFixtures } from './helpers.js';
import { OTHER_EVAL, type RunIds, writeHistory } from './history.js';

let dir: string;
let ids: RunIds;
let history: History;

useFixtures('evalmany-cli-', async (made) => {
  dir = made;
  ids = await writeHistory(dir);
  history = await readHistory([dir]);
});

/** The series of the eval `classify`, by name. */
function seriesOf(summary: HistorySummary): Record<string, SeriesSummary> {
  const classify = summary.evals.find((e) => e.name === 'classify');
  return Object.fromEntries((classify?.series ?? []).map((series) => [series.name, series]));
}

const counts = (bins: readonly { count: number }[]) => bins.map((bin) => bin.count);
const largeRender = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/large-render.json', import.meta.url), 'utf8'),
) as { seriesRows: number; maxSeriesRowsBuilt: number };
describe('bounded Markdown reports', () => {
  it('keeps every eval table before source and trace evidence', () => {
    const template = runOf(history, ids.a1);
    const many = Array.from({ length: 450 }, (_, index) => ({
      ...template,
      evalName: 'a-many',
      runId: `run-${index}`,
      file: `${'source-path/'.repeat(15)}${index}.jsonl`,
    }));
    const summary = summarizeHistory([
      ...many,
      { ...template, evalName: 'b-plain', runId: 'b' },
      { ...template, evalName: 'c-plain', runId: 'c' },
    ]);
    const markdown = renderReport(summary, 'markdown');
    expect(new TextEncoder().encode(markdown).length).toBeLessThanOrEqual(64 * 1024);
    for (const name of ['a-many', 'b-plain', 'c-plain']) {
      expect(markdown).toContain(`### ${name}\n`);
    }
    expect(markdown.indexOf('### c-plain')).toBeGreaterThan(markdown.indexOf('### b-plain'));
    expect(markdown.slice(markdown.indexOf('### c-plain'))).toContain('| Series |');
  });
  it('reserves table space for later evals when the first has many series', () => {
    const template = runOf(history, ids.a1);
    const many = Array.from({ length: 700 }, (_, index) => ({
      ...template,
      evalName: 'a-wide',
      runId: `wide-${index}`,
      labels: { model: `model-${index}`, prompt: 'p' },
    }));
    const summary = summarizeHistory([
      ...many,
      { ...template, evalName: 'b-later', runId: 'later' },
    ]);
    const markdown = renderReport(summary, 'markdown');
    expect(new TextEncoder().encode(markdown).byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(markdown).toContain('### b-later\n');
    expect(markdown.slice(markdown.indexOf('### b-later'))).toContain('| Series |');
    expect(markdown).toContain('omitted');
  });
  it('keeps a table when an eval name alone exceeds its share', () => {
    const template = runOf(history, ids.a1);
    const summary = summarizeHistory([
      { ...template, evalName: 'a'.repeat(80_000), runId: 'huge-name' },
      { ...template, evalName: 'z-later', runId: 'later-name' },
    ]);
    const markdown = renderReport(summary, 'markdown');
    expect(new TextEncoder().encode(markdown).byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(markdown.match(/^\| Series \|/gm)?.length).toBeGreaterThanOrEqual(2);
    expect(markdown).toContain('### z-later\n');
    expect(markdown).toContain('omitted');
  });

  it('keeps the sole table when its eval name exceeds the report limit', () => {
    const summary = summarizeHistory([
      { ...runOf(history, ids.a1), evalName: 'a'.repeat(80_000), runId: 'huge-name' },
    ]);
    const markdown = renderReport(summary, 'markdown');
    expect(new TextEncoder().encode(markdown).byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(markdown).toContain('| Series |');
    expect(markdown).toContain('omitted');
  });

  it('does not format omitted per-case estimate rows', () => {
    const template = runOf(history, ids.a1);
    const first = template.cases[0];
    if (!first) throw new Error('missing case');
    const cases = Array.from({ length: 4000 }, (_, index) => ({
      ...first,
      caseId: `case-${index}`,
    }));
    const summary = summarizeHistory([{ ...template, cases }], { k: [1] });
    const estimates = summary.evals[0]?.series[0]?.passK?.[0]?.cases;
    if (!estimates) throw new Error('missing estimates');
    let formatted = 0;
    for (const estimate of estimates) {
      const caseId = estimate.caseId;
      Object.defineProperty(estimate, 'caseId', {
        get: () => {
          formatted++;
          return caseId;
        },
      });
    }
    const markdown = renderReport(summary, 'markdown');
    expect(markdown).toContain('report line(s) omitted; see source JSONL.');
    const shown = markdown.match(/^\| .* \| case-\d+ \| 1 \|/gm)?.length ?? 0;
    expect(markdown).toContain(`${cases.length - shown + 3} report line(s) omitted;`);
    expect(formatted).toBeLessThan(2000);
  });

  it('does not construct omitted latest-series rows', () => {
    const summary = summarizeHistory([runOf(history, ids.a1)]);
    const evaluation = summary.evals[0];
    const template = evaluation?.series[0];
    const original = template?.runs[0];
    if (!(evaluation && template && original)) throw new Error('missing series');
    let built = 0;
    let incompleteBuilt = 0;
    let flipBuilt = 0;
    const run = {
      ...original,
      get meanTrialMs() {
        built++;
        return original.meanTrialMs;
      },
    };
    const originalCase = original.cases[0];
    if (!originalCase) throw new Error('missing case');
    const incomplete = {
      ...original,
      completed: false,
      get cases() {
        incompleteBuilt++;
        return original.cases;
      },
    };
    const latestCase = {
      ...originalCase,
      get reason() {
        flipBuilt++;
        return originalCase.reason ?? '';
      },
    };
    evaluation.series = Array.from({ length: largeRender.seriesRows }, (_, index) => ({
      ...template,
      name: `model-${index}`,
      runs: [run, incomplete],
      flips: {
        previousRunId: 'before',
        latestRunId: 'after',
        cases: [{ caseId: originalCase.caseId, previous: originalCase, latest: latestCase }],
      },
    }));
    const markdown = renderReport(summary, 'markdown');
    expect(markdown).toContain('table line(s) omitted; see source JSONL.');
    expect(markdown).toContain(`model-0`);
    expect(built).toBeLessThan(largeRender.maxSeriesRowsBuilt);
    expect(incompleteBuilt).toBe(0);
    expect(flipBuilt).toBe(0);
  });

  it('escapes an incomplete run id instead of allowing Markdown links', () => {
    const dangerous = 'id` [link](https://example.invalid)\nnext';
    const summary = summarizeHistory([{ ...runOf(history, ids.b3), runId: dangerous }]);
    const markdown = renderReport(summary, 'markdown');
    expect(markdown).not.toContain('` [link](https://example.invalid)');
    expect(markdown).toContain('\\[link\\]');
    expect(markdown).not.toContain('\nnext');
  });
});

describe('readHistory', () => {
  it('reads each run once, also from nested directories, and skips other files', () => {
    expect(history.runs.map((r) => r.runId).sort()).toEqual(Object.values(ids).sort());
    expect(runOf(history, ids.a1).file).toBe(join(dir, `classify.${ids.a1}.jsonl`));
    // The file holds the run twice; the second copy is skipped.
    expect(runOf(history, ids.other)).toMatchObject({
      evalName: OTHER_EVAL,
      cases: [{ caseId: 'only' }],
      trials: 3,
    });
  });

  it('warns about invalid lines and files, a cut-off last line, orphan events and copies', () => {
    const at = (name: string) => join(dir, name);
    const otherFile = runOf(history, ids.other).file;
    const second = (line: number) =>
      `${otherFile}: line ${line}: an event after RunCompleted of run ${ids.other}; skipped`;
    expect(history.warnings).toHaveLength(10);
    expect(history.warnings).toEqual(
      expect.arrayContaining([
        `${at('empty.jsonl')}: the file is empty; skipped`,
        `${at('broken.jsonl')}: line 1: invalid JSON; skipped`,
        `${at('broken.jsonl')}: line 2: schemaVersion 2 is not supported; skipped`,
        `${at('broken.jsonl')}: run orphan has no RunStarted event; skipped`,
        expect.stringMatching(
          /: line \d+: invalid JSON \(the line is cut off, or the file is not JSON Lines\); skipped$/,
        ),
        `${at(`copies/classify.${ids.a1}.jsonl`)}: run ${ids.a1} is also in ${at(`classify.${ids.a1}.jsonl`)}; skipped`,
        // The first copy has 13 lines: 10 events and the attachment of each of its 3 task calls.
        // The second copy has 10 events after RunCompleted; the reader skips its attachments.
        second(14),
        second(15),
        second(16),
        `${otherFile}: 7 more invalid lines; skipped`,
      ]),
    );
    expect(history.warnings.find((w) => w.includes('cut off'))).toContain(
      `classify.${ids.b3}.jsonl`,
    );
  });

  it('computes the rates with Wilson intervals, errors, tokens and scores of a run', () => {
    const a2 = runOf(history, ids.a2);
    expect(a2).toMatchObject({
      evalName: 'classify',
      time: '2026-10-02T10:00:00.000Z',
      labels: { model: 'model-a', prompt: 'p@1', commit: '0123456789abcdef0123' },
      dataset: { id: 'tickets', size: 4 },
      completed: true,
      ok: false,
      outcomes: { pass: 1, fail: 2, error: 1, skip: 0, xfail: 0, xpass: 0 },
      casePassRate: { passes: 1, n: 3, rate: 1 / 3, ...wilson(1, 3) },
      trialPassRate: { passes: 5, n: 9, rate: 5 / 9, ...wilson(5, 9) },
      errors: 1,
      trials: 10,
      tokens: { input: 100, output: 50 },
    });
    expect(
      a2.cases.map(({ caseId, outcome, passes, failures, errors }) => [
        caseId,
        outcome,
        passes,
        failures,
        errors,
      ]),
    ).toEqual([
      ['a', 'pass', 3, 0, 0],
      ['b', 'fail', 1, 2, 0],
      ['c', 'fail', 1, 2, 0],
      ['d', 'error', 0, 0, 1],
    ]);
    expect(a2.cases[3]?.reason).toBe('Error: scripted error in d');
    expect(a2.scores).toEqual({
      exact: { '1': [1, 1, 1, 0, 0, 1, 0, 1, 0] },
      closeness: { '1': [0.95, 0.95, 0.95, 0.35, 0.35, 0.95, 0.35, 0.95, 0.35] },
    });
    expect(a2.meanTrialMs).toBeGreaterThanOrEqual(0);
  });

  it('keeps the cases of a run whose file is cut off, and flags it as incomplete', () => {
    expect(runOf(history, ids.b3)).toMatchObject({
      completed: false,
      ok: null,
      cases: [{ caseId: 'a', outcome: 'pass' }],
    });
  });

  it('reads ok from the summary of RunCompleted; no run of the history stopped early', () => {
    // C1 passes its only case. A2 has cases that failed or errored.
    expect(runOf(history, ids.c1).ok).toBe(true);
    expect(runOf(history, ids.a2).ok).toBe(false);
    for (const { stoppedBy } of history.runs) expect(stoppedBy).toBeUndefined();
  });

  it('throws for a path that does not exist', async () => {
    await expect(readHistory([join(dir, 'missing')])).rejects.toThrow(/ENOENT/);
  });
});

describe('summarizeHistory', () => {
  it('makes one series per label value, oldest run first, with - for a missing label', () => {
    const summary = summarizeHistory(history.runs);
    expect(summary).toMatchObject({ by: ['model', 'prompt'], mark: [], since: null, last: null });
    expect(summary.evals.map((e) => e.name)).toEqual([OTHER_EVAL, 'classify']);
    expect(summary.evals[0]?.series.map((s) => s.name)).toEqual(['model-a · -']);
    const series = seriesOf(summary);
    expect(Object.keys(series)).toEqual([
      'model-a · p@1',
      'model-a · p@2',
      'model-b · p@1',
      'model-c · p@1',
    ]);
    expect(series['model-b · p@1']?.runs.map((r) => r.runId)).toEqual([ids.b1, ids.b2, ids.b3]);
    expect(series['model-a · p@2']).toMatchObject({ key: ['model-a', 'p@2'], flips: null });
    expect(summarizeHistory(history.runs, { by: [] }).evals[1]?.series[0]?.name).toBe('all');
  });

  it('marks dataset and prompt changes against the previous completed run', () => {
    const summary = summarizeHistory(history.runs, { by: ['model'] });
    expect(summary.mark).toEqual(['prompt']);
    const runs = seriesOf(summary)['model-a']?.runs ?? [];
    expect(runs.map((r) => [r.runId, r.datasetChanged, r.policyChanges, r.labelChanges])).toEqual([
      [ids.a1, false, [], []],
      [ids.a2, false, [], []],
      [ids.a3, true, [], [{ label: 'prompt', previous: 'p@1', latest: 'p@2' }]],
    ]);
    const b3 = seriesOf(summary)['model-b']?.runs.at(-1);
    expect(b3).toMatchObject({ runId: ids.b3, completed: false, datasetChanged: false });
  });

  it('marks a change between no label, the label "-" and an empty label', () => {
    const before = runOf(history, ids.a1);
    const summaryOf = (labels: Record<string, string>[]) =>
      summarizeHistory(
        labels.map((own, index) => ({
          ...before,
          runId: `r${index}`,
          time: `2026-10-05T0${index}:00:00.000Z`,
          labels: own,
        })),
        { by: [] },
      );
    const changes = (labels: Record<string, string>[]) =>
      summaryOf(labels).evals[0]?.series[0]?.runs.map((r) => r.labelChanges);
    const change = (previous: string, latest: string) => [{ label: 'prompt', previous, latest }];

    // Each step is a change. No label shows as `-`, so the label `-` shows in quotes next to it.
    expect(
      changes([{}, { prompt: '-' }, {}, { prompt: '' }, {}, { prompt: '-' }, { prompt: '' }]),
    ).toEqual([
      [],
      change('-', '"-"'),
      change('"-"', '-'),
      change('-', '""'),
      change('""', '-'),
      change('-', '"-"'),
      change('-', '""'),
    ]);
    // The same label twice is no change.
    expect(
      changes([{}, {}, { prompt: '-' }, { prompt: '-' }, { prompt: '' }, { prompt: '' }]),
    ).toEqual([[], [], change('-', '"-"'), [], change('-', '""'), []]);
    // The Markdown says which label the run changed to.
    const markdown = renderReport(summaryOf([{}, { prompt: '-' }]), 'markdown');
    expect(markdown).toContain('prompt changed to "-" at 2026-10-05 01:00');
  });

  // A run whose file is cut off can hold a half-written state, so it is no base for a change. The
  // run after it is compared with the run before it.
  it('compares a run with the previous completed run, and skips an incomplete run between them', () => {
    const before = runOf(history, ids.a1);
    const at = (runId: string, hour: number, fields: Partial<HistoryRun>): HistoryRun => ({
      ...before,
      runId,
      time: `2026-10-05T0${hour}:00:00.000Z`,
      ...fields,
    });
    const odd = {
      dataset: { ...before.dataset, hash: 'sha256:odd' },
      policy: { ...before.policy, trials: 5 },
    };
    const marks = (runs: HistoryRun[]) =>
      summarizeHistory(runs, { by: [] }).evals[0]?.series[0]?.runs.map((r) => [
        r.runId,
        r.datasetChanged,
        r.policyChanges,
      ]);

    // C equals A. The incomplete B between them differs from both, and is no reason for a change.
    expect(
      marks([at('A', 1, {}), at('B', 2, { ...odd, completed: false, ok: null }), at('C', 3, {})]),
    ).toEqual([
      ['A', false, []],
      ['B', false, []],
      ['C', false, []],
    ]);
    // C differs from A and equals B. The incomplete B must not hide the change.
    expect(
      marks([at('A', 1, {}), at('B', 2, { ...odd, completed: false, ok: null }), at('C', 3, odd)]),
    ).toEqual([
      ['A', false, []],
      ['B', false, []],
      ['C', true, [{ field: 'trials', previous: 3, latest: 5 }]],
    ]);
  });

  it('marks a change of the trial policy, compared as canonical JSON', () => {
    const runs = seriesOf(summarizeHistory(history.runs, { by: ['model'] }))['model-c']?.runs ?? [];
    expect(runs.map((r) => [r.runId, r.datasetChanged, r.policyChanges])).toEqual([
      [ids.c1, false, []],
      [
        ids.c2,
        false,
        [
          { field: 'trials', previous: 3, latest: 5 },
          { field: 'verdict', previous: 'majority', latest: { atLeast: 4 } },
        ],
      ],
    ]);
    expect(runs[1]?.policy).toEqual({
      trials: 5,
      verdict: { atLeast: 4 },
      earlyStop: false,
      errorRetries: 0,
    });
    // The same policy with its keys in another order, and an equal verdict object, is no change.
    const c2 = runOf(history, ids.c2);
    const same = {
      ...c2,
      runId: 'same-policy',
      time: '2026-10-05T00:00:00.000Z',
      policy: { errorRetries: 0, verdict: { atLeast: 4 }, earlyStop: false, trials: 5 },
    };
    const series = summarizeHistory([c2, same], { by: [] }).evals[0]?.series[0];
    expect(series?.runs.map((r) => r.policyChanges)).toEqual([[], []]);
  });

  it('bins per-case trial pass rates and score values over the completed runs only', () => {
    const series = seriesOf(summarizeHistory(history.runs, { by: ['model'] }));
    // a 9/9, b 6/9, c 1/9, d 5/6 (A2 has no counted trial of d), e 3/3.
    expect(series['model-a']?.caseConsistency).toEqual([
      { label: '0%', count: 0 },
      { label: '(0, 25%]', count: 1 },
      { label: '(25%, 50%]', count: 0 },
      { label: '(50%, 75%]', count: 1 },
      { label: '(75%, 100%)', count: 1 },
      { label: '100%', count: 2 },
    ]);
    // B3 is incomplete: its trials of case a are left out. a 6/6, b 5/6, c 3/6, d 6/6.
    expect(counts(series['model-b']?.caseConsistency ?? [])).toEqual([0, 0, 1, 0, 1, 2]);
    const scores = series['model-a']?.scoreDistributions ?? [];
    expect(scores.map((s) => [s.scorer, counts(s.bins)])).toEqual([
      ['closeness@1', [0, 0, 0, 12, 0, 0, 0, 0, 0, 24]],
      ['exact@1', [12, 0, 0, 0, 0, 0, 0, 0, 0, 24]],
    ]);
    expect(scores[1]?.bins.map((bin) => bin.label)).toEqual([
      '[0.0, 0.1)',
      '[0.1, 0.2)',
      '[0.2, 0.3)',
      '[0.3, 0.4)',
      '[0.4, 0.5)',
      '[0.5, 0.6)',
      '[0.6, 0.7)',
      '[0.7, 0.8)',
      '[0.8, 0.9)',
      '[0.9, 1.0]',
    ]);
    expect(counts(series['model-b']?.scoreDistributions[1]?.bins ?? [])).toEqual([
      4, 0, 0, 0, 0, 0, 0, 0, 0, 20,
    ]);
  });

  it('lists the cases that flipped between the latest two completed runs', () => {
    const series = seriesOf(summarizeHistory(history.runs, { by: ['model'] }));
    const flips = series['model-a']?.flips;
    expect(flips).toMatchObject({ previousRunId: ids.a2, latestRunId: ids.a3 });
    // Case e is only in A3, so it is not a flip.
    expect(flips?.cases.map((f) => [f.caseId, f.previous.outcome, f.latest.outcome])).toEqual([
      ['b', 'fail', 'pass'],
      ['d', 'error', 'pass'],
    ]);
    // B3 is incomplete, so B2 is the latest run.
    expect(series['model-b']?.flips).toMatchObject({
      previousRunId: ids.b1,
      latestRunId: ids.b2,
      cases: [{ caseId: 'c', previous: { outcome: 'fail' }, latest: { outcome: 'pass' } }],
    });
  });

  it('selects the window with since and last, and compares with runs before it', () => {
    const since = summarizeHistory(history.runs, {
      by: ['model'],
      since: new Date('2026-10-02T00:00:00Z'),
    });
    expect(since.since).toBe('2026-10-02T00:00:00.000Z');
    const series = seriesOf(since);
    expect(series['model-b']?.runs.map((r) => r.runId)).toEqual([ids.b2, ids.b3]);
    expect(series['model-b']?.flips?.previousRunId).toBe(ids.b1);
    // B2 only: a 3/3, b 2/3, c 2/3, d 3/3.
    expect(counts(series['model-b']?.caseConsistency ?? [])).toEqual([0, 0, 0, 2, 0, 2]);

    // The latest run of model-b is incomplete, so the window has no completed run.
    const last = seriesOf(summarizeHistory(history.runs, { by: ['model'], last: 1 }));
    expect(last['model-a']?.runs.map((r) => [r.runId, r.datasetChanged])).toEqual([[ids.a3, true]]);
    expect(last['model-b']).toMatchObject({
      runs: [{ runId: ids.b3 }],
      flips: null,
      scoreDistributions: [],
    });
    expect(counts(last['model-b']?.caseConsistency ?? [])).toEqual([0, 0, 0, 0, 0, 0]);

    expect(summarizeHistory(history.runs, { evalName: 'classify' }).evals).toHaveLength(1);
    expect(summarizeHistory(history.runs, { since: new Date('2027-01-01') }).evals).toEqual([]);
  });

  it('rejects an invalid window', () => {
    expect(() => summarizeHistory(history.runs, { last: 0 })).toThrow(RangeError);
    expect(() => summarizeHistory(history.runs, { last: 1.5 })).toThrow(RangeError);
    expect(() => summarizeHistory(history.runs, { since: new Date('soon') })).toThrow(RangeError);
  });
});

describe('renderReport as HTML', () => {
  it('writes one page with a chart per eval, each series, and escaped strings', () => {
    const page = renderReport(summarizeHistory(history.runs, { by: ['model'] }), 'html');
    expect(page.startsWith('<!doctype html>')).toBe(true);
    expect(page).not.toContain('<script');
    expect(page.match(/<svg class="trend"/g)).toHaveLength(2);
    for (const name of ['model-a', 'model-b', 'exact@1', 'closeness@1', ids.b3, 'p@2']) {
      expect(page).toContain(name);
    }
    expect(page).toContain('&lt;other &amp; &quot;eval&quot;&gt;');
    expect(page).not.toContain(OTHER_EVAL);
    expect(page).toContain('Incomplete runs');
    expect(page).toContain('policy changed: trials 3 → 5, verdict majority → at least 4');
    expect(page).toContain('prefers-color-scheme: dark');
  });
});

describe('renderReport as Markdown', () => {
  it('writes a table per eval with rates, a fixed-scale sparkline, prompt changes and flips', () => {
    const text = renderReport(summarizeHistory(history.runs, { by: ['model'] }), 'markdown');
    expect(text).toContain('### classify');
    expect(text).toContain('### \\<other \\& "eval"\\>');
    // Trial pass rates: A1 8/12, A2 5/9, A3 11/15; B1 and B2 10/12. The fake clock makes every trial 0 ms.
    expect(text).toContain(
      `| model-a | p@2 | 3 | 4 pass, 1 fail | 80.0% (${interval(4, 5)}) (5 cases, 15 trials) | 73.3% (${interval(11, 15)}) (5 cases, 15 trials) | \`▆▅▆\` | 0 | 0 ms | 2026-10-03 10:00 · 0123456 · ⚠ dataset changed | dataset changed at 2026-10-03 10:00; prompt changed to p@2 at 2026-10-03 10:00 |`,
    );
    // C2 has 5 trials and needs 4 passes; C1 had 3 trials and a majority verdict.
    const policy = 'policy changed: trials 3 → 5, verdict majority → at least 4';
    expect(text).toContain(
      `| model-c | p@1 | 2 | 1 pass | 100.0% (${interval(1, 1)}) (1 cases, 5 trials) | 80.0% (${interval(4, 5)}) (1 cases, 5 trials) | \`█▇\` | 0 | 0 ms | 2026-10-02 12:00 · ⚠ ${policy} | ${policy} at 2026-10-02 12:00 |`,
    );
    expect(text).toMatch(/\| model-b \| p@1 \| 2 \(\+1 incomplete\) \|.*\| `▇▇` \|/);
    expect(text).toContain('| model-a | b | fail (1/3) | pass (3/3) |');
    expect(text).toContain(`run ${ids.b3}`);
    expect(text).toContain('fixed scale from ▁ 0% to █ 100%');
  });

  it('omits unknown usage and metric means', () => {
    const text = renderReport(
      summarizeHistory(
        history.runs.map(({ metrics: _metrics, ...record }) => ({
          ...record,
          tokens: null,
          cost: null,
          scorerTokens: null,
          scorerCost: null,
        })),
        { by: ['model'] },
      ),
      'markdown',
    );
    expect(text).not.toContain('| Series | Tokens in');
    expect(text).not.toContain('Metric means');
  });

  it('shows only known usage columns and keeps missing values unknown', () => {
    const source = runOf(history, ids.a1);
    const text = renderReport(
      summarizeHistory(
        [
          {
            ...source,
            runId: 'known-usage',
            labels: { model: 'known' },
            tokens: { input: 10, output: 5 },
            cost: null,
            scorerTokens: null,
            scorerCost: null,
          },
          {
            ...source,
            runId: 'unknown-usage',
            labels: { model: 'missing' },
            tokens: null,
            cost: null,
            scorerTokens: null,
            scorerCost: null,
          },
        ],
        { by: ['model'] },
      ),
      'markdown',
    );
    expect(text).toContain('| Series | Tokens in | Tokens out |');
    expect(text).not.toContain('Cached');
    expect(text).not.toContain('Reasoning');
    expect(text).not.toContain('Cost (USD)');
    expect(text).not.toContain('Judge share');
    expect(text).toContain('| missing | unknown | unknown |');
  });

  it('lists metric means only for series that recorded metrics', () => {
    const source = runOf(history, ids.a1);
    const { metrics: _metrics, ...withoutMetrics } = source;
    const text = renderReport(
      summarizeHistory(
        [
          {
            ...source,
            runId: 'recorded-metric',
            labels: { model: 'recorded' },
            metrics: { quality: [0.5, 1] },
          },
          {
            ...withoutMetrics,
            runId: 'missing-metric',
            labels: { model: 'missing' },
          },
        ],
        { by: ['model'] },
      ),
      'markdown',
    );
    expect(text).toContain('| Series | Metric means |');
    expect(text).toContain('| recorded | quality: 0.75 |');
    expect(text).not.toContain('| missing | none |');
  });
});

describe('renderReport: the same facts in HTML and Markdown', () => {
  const sortedTables = (tables: string[][][]) => tables.map((t) => JSON.stringify(t)).sort();

  it('shows the same tables in both: latest runs, usage, flips and incomplete runs', () => {
    const summary = summarizeHistory(history.runs, { by: ['model'] });
    const markdown = renderReport(summary, 'markdown');
    const page = renderReport(summary, 'html');
    const tables = markdownTables(markdown);
    // The latest runs of each eval come first. Then the other eval has usage, and classify has
    // usage, flips and incomplete runs. The last column of each table tells it.
    expect(tables.map(([header]) => header?.at(-1))).toEqual([
      'Latest run (UTC)',
      'Changes in the window',
      'Tokens out',
      'Tokens out',
      'Reason (latest)',
      'Completed cases',
    ]);
    expect(sortedTables(htmlTables(page))).toEqual(sortedTables(tables));
    // HTML adds the counts of each rate to the same cells: the latest run of model-a passed 4 of 5
    // cases and 11 of 15 trials.
    const shared = htmlTableCells(page).flat(2).join('\n');
    expect(shared).toContain('<span class="muted" title="4 of 5 cases passed">4/5</span>');
    expect(shared).toContain('<span class="muted" title="11 of 15 trials passed">11/15</span>');
    for (const text of [markdown, page]) {
      // The other eval has one run, so no series of it has flips.
      expect(text).toContain('No series has two completed runs to compare.');
      expect(text).toContain('Trend: the trial pass rate of each completed run in the window');
    }
  });

  it('colors each series as in the legend, and shows the counts of each rate in the run list', () => {
    const page = renderReport(
      summarizeHistory(
        history.runs.filter(
          ({ evalName, labels: { model } }) =>
            evalName === 'classify' && (model === 'model-a' || model === 'model-b'),
        ),
        { by: ['model'] },
      ),
      'html',
    );
    const keyed =
      /<span class="series"><svg class="key ([^"]+)"[^>]*>[\s\S]*?<\/svg><span>([^<]*)<\/span><\/span>/g;
    const keys = (markup: string) =>
      [...markup.matchAll(keyed)].map(([, key = '', name = '']): [string, string] => [name, key]);
    const legendStart = page.indexOf('<ul class="legend">');
    const legend = new Map(keys(page.slice(legendStart, page.indexOf('</ul>', legendStart))));
    expect([...legend.keys()]).toEqual(['model-a', 'model-b']);
    expect(new Set(legend.values()).size).toBe(2);
    // Each row of the tables that Markdown has too: 2 latest runs, 2 usage rows, 3 flips and 1
    // incomplete run.
    const rows = htmlTableCells(page).flatMap((table) =>
      table.slice(1).map(([series = '']) => series),
    );
    expect(rows).toHaveLength(8);
    for (const cell of rows) {
      const [name = '', key] = keys(cell)[0] ?? [];
      expect(key).toBeDefined();
      expect(key).toBe(legend.get(name));
    }
    // The list of all runs: A3 of model-a passed 11 of 15 trials.
    const listStart = page.indexOf('<summary>All ');
    const runList = page.slice(listStart, page.indexOf('</details>', listStart));
    expect(runList).toContain(
      `title="11 of 15 trials passed">11/15</span><br><span class="muted">${interval(11, 15)}</span>`,
    );
  });

  it('shows at most 20 flips of a series in both, with the reason cut at 300 characters', () => {
    const template = runOf(history, ids.c1);
    const ids25 = Array.from({ length: 25 }, (_, i) => `case-${String(i + 1).padStart(2, '0')}`);
    const verdict = (caseId: string, passed: boolean, reason?: string): CaseRecord => ({
      caseId,
      tags: [],
      outcome: passed ? 'pass' : 'fail',
      passes: passed ? 3 : 0,
      failures: passed ? 0 : 3,
      errors: 0,
      ...(reason !== undefined && { reason }),
    });
    const before: HistoryRun = {
      ...template,
      runId: 'before',
      time: '2026-10-05T01:00:00.000Z',
      cases: ids25.map((id) => verdict(id, true)),
      outcomes: { pass: 25, fail: 0, error: 0, skip: 0, xfail: 0, xpass: 0 },
    };
    const after: HistoryRun = {
      ...before,
      runId: 'after',
      time: '2026-10-05T02:00:00.000Z',
      cases: ids25.map((id, i) => verdict(id, false, i === 0 ? 'x'.repeat(400) : `wrong ${i}`)),
      outcomes: { pass: 0, fail: 25, error: 0, skip: 0, xfail: 0, xpass: 0 },
      metrics: { quality: [0.5, 1] },
    };
    const summary = summarizeHistory([before, after], { by: [] });
    const tables = markdownTables(renderReport(summary, 'markdown'));
    expect(sortedTables(htmlTables(renderReport(summary, 'html')))).toEqual(sortedTables(tables));
    const flips = tables.find(([header]) => header?.includes('Reason (latest)')) ?? [];
    expect(flips).toHaveLength(22);
    expect(flips[1]).toEqual(['all', 'case-01', 'pass (3/3)', 'fail (0/3)', `${'x'.repeat(300)}…`]);
    expect(flips.at(-1)).toEqual(['all', '… 5 more', '', '', '']);
    expect(tables).toContainEqual([
      ['Series', 'Metric means'],
      ['all', 'quality: 0.75'],
    ]);
  });
});

describe('renderReport', () => {
  it('writes HTML by default, and rejects a format that it cannot write', () => {
    const summary = summarizeHistory(history.runs, { by: ['model'] });
    expect(renderReport(summary)).toBe(renderReport(summary, 'html'));
    expect(() => renderReport(summary, 'json' as never)).toThrow(
      'renderReport: format must be "html" or "markdown", got "json"',
    );
  });
});

/** The 95% Wilson interval as the reports write it: `37.6–96.4%`. */
function interval(passes: number, n: number): string {
  const { low, high } = wilson(passes, n);
  return `${(low * 100).toFixed(1)}–${(high * 100).toFixed(1)}%`;
}

/** Each table of a Markdown text: its header and its rows, each cell as the text that it shows. */
function markdownTables(text: string): string[][][] {
  const tables: string[][][] = [];
  let table: string[][] | undefined;
  for (const line of text.split('\n')) {
    if (!line.startsWith('| ')) {
      table = undefined;
      continue;
    }
    if (/^\| (:--|--:)( \| (:--|--:))* \|$/.test(line)) continue;
    if (!table) {
      table = [];
      tables.push(table);
    }
    table.push(
      line
        .slice(2, -2)
        .split(/(?<!\\) \| /)
        .map((cell) => cell.replace(/^`(.*)`$/, '$1').replace(/\\(.)/g, '$1')),
    );
  }
  return tables;
}

/** The markup of each cell of each table of the report part of an HTML page, except the list of all runs. */
function htmlTableCells(page: string): string[][][] {
  const end = page.indexOf('<section class="run-page"');
  const report = (end < 0 ? page : page.slice(0, end)).replace(/<details[\s\S]*?<\/details>/g, '');
  return [...report.matchAll(/<table>([\s\S]*?)<\/table>/g)].map(([, table]) =>
    [...(table ?? '').matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(([, row]) =>
      [...(row ?? '').matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map(([, cell]) => cell ?? ''),
    ),
  );
}

/**
 * The cells of `htmlTableCells` as `markdownTables` gives them: the text, and a rate without the
 * counts that HTML adds (`80.0% 4/5`, then the interval) as Markdown writes it (`80.0% (interval)`).
 */
function htmlTables(page: string): string[][][] {
  const rateCounts =
    / <span class="muted" title="\d+ of \d+ (?:cases|trials) passed">\d+\/\d+<\/span><br><span class="muted">([^<]*)<\/span>/;
  const text = (markup: string) =>
    markup
      .replace(rateCounts, ' ($1)')
      .replace(/<[^>]*>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
  return htmlTableCells(page).map((table) => table.map((row) => row.map(text)));
}
