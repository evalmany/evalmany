import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from '@trialkit/core/util';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import {
  compareRuns,
  type History,
  type HistoryRun,
  type HistorySummary,
  readHistory,
  summarizeHistory,
} from '../src/index.js';
import { withClock } from './compare-history.js';
import { configHashOf, shortHashOf } from './config-history.js';
import { useFixtures } from './fixtures.js';
import { record } from './history.js';

const PASS = ['pass', 'pass', 'pass'] as const;
const FAIL = ['fail', 'fail', 'fail'] as const;

/** Two hashes with the same first 12 digits, so that the reports cut them to the same text, and a third one. */
const HASH_A = `sha256:0123456789ab${'c'.repeat(52)}`;
const HASH_B = `sha256:0123456789ab${'d'.repeat(52)}`;
const HASH_C = `sha256:${'f'.repeat(64)}`;

/** One run of the fixture, and what makes its series. */
interface Spec {
  evalName: string;
  labels?: Record<string, string>;
  config?: Record<string, unknown>;
  /** The config hash that the file of the run says, when it is not the hash of the config. */
  configHash?: string;
  /** In head, case `b`, which has the tag `regression`, fails. */
  breaks?: boolean;
  /** The side that has the run. Default: both. */
  only?: 'base' | 'head';
}

/**
 * The runs of each side, oldest first, in one eval for each kind of name. Where two runs read
 * alike, the first one breaks in head and the second one passes. A report that merged the two
 * would show the latest run, which passes, and see no regression.
 */
const SPECS: Record<string, Spec> = {
  // --by config.x: the number 1 and the string "1"; null and the string "null"; no x and "-".
  'kinds/number': { evalName: 'kinds', config: { x: 1 }, breaks: true },
  'kinds/number-text': { evalName: 'kinds', config: { x: '1' } },
  'kinds/null': { evalName: 'kinds', config: { x: null }, breaks: true },
  'kinds/null-text': { evalName: 'kinds', config: { x: 'null' } },
  'kinds/absent': { evalName: 'kinds', config: { other: true }, breaks: true },
  'kinds/dash': { evalName: 'kinds', config: { x: '-' } },
  // --by config.x: no two values read alike, so no name changes.
  'plain/model': { evalName: 'plain', config: { x: 'gpt-5.2' } },
  'plain/effort': { evalName: 'plain', config: { x: 'low' } },
  'plain/number': { evalName: 'plain', config: { x: 12 } },
  'plain/null-text': { evalName: 'plain', config: { x: 'null' } },
  'plain/number-text': { evalName: 'plain', config: { x: '1' } },
  'plain/dash': { evalName: 'plain', config: { x: '-' } },
  // --by model: a label "-", an empty label, and a run without the label.
  'labels/absent': { evalName: 'labels', labels: {}, breaks: true },
  'labels/dash': { evalName: 'labels', labels: { model: '-' } },
  'labels/empty': { evalName: 'labels', labels: { model: '' } },
  'labels/model': { evalName: 'labels', labels: { model: 'gpt-5.2' } },
  // --by config: two configs with one short hash, a third config, and a run without a config.
  'hashes/a': { evalName: 'hashes', config: { n: 1 }, configHash: HASH_A, breaks: true },
  'hashes/b': { evalName: 'hashes', config: { n: 2 }, configHash: HASH_B },
  'hashes/c': { evalName: 'hashes', config: { n: 3 }, configHash: HASH_C },
  'hashes/none': { evalName: 'hashes', labels: {} },
  // --by config: the short hashes differ.
  'distinct/a': { evalName: 'distinct', config: { n: 1 } },
  'distinct/b': { evalName: 'distinct', config: { n: 2 } },
  // --by config.x: each side has a series that the other side lacks.
  'split/null': { evalName: 'split', config: { x: null }, only: 'base' },
  'split/null-text': { evalName: 'split', config: { x: 'null' }, only: 'head' },
};

let dir: string;
let baseDir: string;
let headDir: string;
let baseIds: Record<string, string>;
let headIds: Record<string, string>;
let base: History;
let head: History;

useFixtures('trialkit-series-', async (made) => {
  dir = made;
  baseDir = join(dir, 'base');
  headDir = join(dir, 'head');
  await withClock(async () => {
    baseIds = await writeSide(baseDir, 'base');
    headIds = await writeSide(headDir, 'head');
  });
  base = await readHistory([baseDir]);
  head = await readHistory([headDir]);
});

/** Records the runs of `SPECS` that the side has, one a minute, and returns their ids by spec name. */
async function writeSide(sideDir: string, side: 'base' | 'head'): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const [index, [name, spec]] of Object.entries(SPECS).entries()) {
    if (spec.only !== undefined && spec.only !== side) continue;
    const runId = await record(sideDir, {
      time: `2026-10-0${side === 'base' ? 2 : 3}T10:${String(index).padStart(2, '0')}:00.000Z`,
      labels: spec.labels ?? {},
      evalName: spec.evalName,
      tags: { b: ['regression'] },
      script: { a: PASS, b: side === 'head' && spec.breaks ? FAIL : PASS, c: PASS },
      ...(spec.config && { config: spec.config }),
    });
    ids[name] = runId;
    if (spec.configHash) await setConfigHash(sideDir, spec.evalName, runId, spec.configHash);
  }
  return ids;
}

/** Makes the file of the run say that its config has the hash. The reader does not check it. */
async function setConfigHash(
  sideDir: string,
  evalName: string,
  runId: string,
  configHash: string,
): Promise<void> {
  const file = join(sideDir, `${evalName}.${runId}.jsonl`);
  const lines = (await readFile(file, 'utf8')).split('\n');
  lines[0] = JSON.stringify({ ...JSON.parse(lines[0] ?? ''), configHash });
  await writeFile(file, lines.join('\n'));
}

function idOf(ids: Record<string, string>, spec: string): string {
  const found = ids[spec];
  if (found === undefined) throw new Error(`the fixture has no run ${spec}`);
  return found;
}

/** The ids of one run of a spec, on both sides. */
const bothIds = (spec: string) => [idOf(baseIds, spec), idOf(headIds, spec)];

const runsOf = (history: History, evalName: string): HistoryRun[] =>
  history.runs.filter((run) => run.evalName === evalName);

/** A run of the fixture with another id, and with the changes. */
function variant(runId: string, change: Partial<HistoryRun> = {}): HistoryRun {
  const [first] = runsOf(base, 'kinds');
  if (!first) throw new Error('the fixture has no run');
  return { ...first, runId, ...change };
}

/** What makes the series of a run by `config.x`: the canonical JSON of the field, or `absent`. */
function identityOf({ config }: HistoryRun): string {
  const { x } = config ?? {};
  return x === undefined ? 'absent' : canonicalJson(x);
}

/** The run ids of each series of the eval, by series name. */
function seriesRuns(summary: HistorySummary, evalName: string): Record<string, string[]> {
  const found = summary.evals.find((e) => e.name === evalName);
  return Object.fromEntries(
    (found?.series ?? []).map((series) => [series.name, series.runs.map((run) => run.runId)]),
  );
}

/** The sorted names of the series of the first eval. */
function namesOf(runs: HistoryRun[], by: string[]): string[] {
  const series = summarizeHistory(runs, { by }).evals[0]?.series ?? [];
  return series.map(({ name }) => name).sort();
}

/** `sha256:` and 12 hex digits of a hash, then `…`: how the reports show it. */
const shown = (hash: string) => `${hash.slice(0, 19)}…`;

describe('summarizeHistory: a series is made by the value, not by the text of the value', () => {
  const baseId = (spec: string) => idOf(baseIds, spec);

  it('makes a series for each kind of value of a config field, also when they read alike', () => {
    const summary = summarizeHistory(base.runs, { by: ['config.x'] });
    // The number 1 and the string "1" are two series. So are null and the string "null", and a
    // run without the field and the string "-". Each name says which series it is.
    expect(seriesRuns(summary, 'kinds')).toEqual({
      '1': [baseId('kinds/number')],
      '"1"': [baseId('kinds/number-text')],
      null: [baseId('kinds/null')],
      '"null"': [baseId('kinds/null-text')],
      '-': [baseId('kinds/absent')],
      '"-"': [baseId('kinds/dash')],
    });
    for (const series of summary.evals.find((e) => e.name === 'kinds')?.series ?? []) {
      expect(series.key).toEqual([series.name]);
    }
  });

  it('shows each value as it is when no other series of the eval shows the same text', () => {
    const summary = summarizeHistory(base.runs, { by: ['config.x'] });
    // The eval `plain` has the strings "null", "1" and "-" and no series that they read like. The
    // eval `kinds` in the same summary has the quotes.
    expect(seriesRuns(summary, 'plain')).toEqual({
      'gpt-5.2': [baseId('plain/model')],
      low: [baseId('plain/effort')],
      '12': [baseId('plain/number')],
      null: [baseId('plain/null-text')],
      '1': [baseId('plain/number-text')],
      '-': [baseId('plain/dash')],
    });
  });

  it('makes a series for a label "-", for an empty label and for a run without the label', () => {
    const summary = summarizeHistory(base.runs, { by: ['model'] });
    expect(seriesRuns(summary, 'labels')).toEqual({
      '-': [baseId('labels/absent')],
      '"-"': [baseId('labels/dash')],
      '""': [baseId('labels/empty')],
      'gpt-5.2': [baseId('labels/model')],
    });
  });

  it('makes a series for each config hash, and shows full hashes when two short hashes are equal', () => {
    const summary = summarizeHistory(base.runs, { by: ['config'] });
    // The first 12 digits of two hashes are equal, so each hash of the eval shows in full.
    expect(seriesRuns(summary, 'hashes')).toEqual({
      [HASH_A]: [baseId('hashes/a')],
      [HASH_B]: [baseId('hashes/b')],
      [HASH_C]: [baseId('hashes/c')],
      '-': [baseId('hashes/none')],
    });
    // The eval `distinct` in the same summary has no two hashes that read alike: short hashes.
    expect(seriesRuns(summary, 'distinct')).toEqual({
      [shown(configHashOf({ n: 1 }))]: [baseId('distinct/a')],
      [shown(configHashOf({ n: 2 }))]: [baseId('distinct/b')],
    });
  });

  it('shows a string that has quotes next to the string without them', () => {
    const runs = [null, 'null', '"null"'].map((x, i) => variant(`r${i}`, { config: { x } }));
    expect(namesOf(runs, ['config.x'])).toEqual(['"\\"null\\""', '"null"', 'null'].sort());
  });

  it('shows a string that looks like a short hash next to the value that has that short hash', () => {
    const long = 'x'.repeat(60);
    const runs = [long, shortHashOf(long)].map((x, i) => variant(`r${i}`, { config: { x } }));
    expect(namesOf(runs, ['config.x'])).toEqual(
      [`"${shortHashOf(long)}"`, shortHashOf(long)].sort(),
    );
  });

  it('shows a long string next to a long value that has the same text', () => {
    const list = Array.from({ length: 30 }, (_, i) => i);
    const runs = [list, canonicalJson(list)].map((x, i) => variant(`r${i}`, { config: { x } }));
    // Both would show the short hash of the same text. The list keeps its name, and the string has another.
    const names = namesOf(runs, ['config.x']);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    expect(names).toContain(shortHashOf(canonicalJson(list)));
  });

  it('shows a value with the separator of the name in quotes when two names would read alike', () => {
    const runs = [
      variant('r1', { labels: { model: 'a · b', prompt: 'c' } }),
      variant('r2', { labels: { model: 'a', prompt: 'b · c' } }),
    ];
    expect(namesOf(runs, ['model', 'prompt'])).toEqual(['"a · b" · c', 'a · "b · c"'].sort());
    // A name that no other name equals shows as it is.
    expect(namesOf(runs.slice(0, 1), ['model', 'prompt'])).toEqual(['a · b · c']);
  });

  it('keeps the name of a series whose runs all have the value "-"', () => {
    const runs = [1, 2, 3].map((n) => variant(`r${n}`, { labels: { model: '-' } }));
    const [series] = summarizeHistory(runs, { by: ['model'] }).evals[0]?.series ?? [];
    expect(series?.name).toBe('-');
    expect(series?.runs).toHaveLength(3);
  });

  it('shows an empty label as "" and not as nothing', () => {
    const runs = ['', 'gpt-5.2'].map((model, i) => variant(`r${i}`, { labels: { model } }));
    expect(namesOf(runs, ['model'])).toEqual(['""', 'gpt-5.2']);
  });
});

// The names of the series of an eval tell the series apart, whatever the values are, and a series
// holds the runs of one value. The values come from texts that read alike: a value and the text
// of its canonical JSON, and a few texts that have the marks of a name. The seed and the number
// of cases are fixed, so each machine sees the same cases, and a failure prints the smallest one.
describe('summarizeHistory and compareRuns: the properties of a series', () => {
  const SEED = 20261106;
  const CASES = 300;
  const TEXTS = [
    '-',
    '',
    'null',
    'true',
    '1',
    '"1"',
    '"',
    '[1]',
    '{"a":1}',
    'a',
    'a · b',
    'b · a',
    'sha256:0123456789ab…',
    'x',
  ];
  const scalar = fc.constantFrom<unknown>(null, true, 0, 1, -1.5, ...TEXTS);
  const json: fc.Arbitrary<unknown> = fc.oneof(
    scalar,
    fc.array(scalar, { maxLength: 2 }),
    fc.record({ a: scalar }),
  );
  /** Some values, and the canonical JSON of some of them as strings: they show alike. */
  const values = fc.array(json, { minLength: 1, maxLength: 4 }).chain((some) =>
    fc.subarray(
      some.flatMap((x) => [x, canonicalJson(x)]),
      { minLength: 1 },
    ),
  );

  /** One run for each value of the config field `x`, and a run without the field when `absent`. */
  const withField = (found: readonly unknown[], absent: boolean): HistoryRun[] => [
    ...found.map((x, i) => variant(`r${i}`, { config: { x } })),
    ...(absent ? [variant('none', { config: { other: 1 } })] : []),
  ];

  it('has one series for each value of a config field, with a name of its own', () => {
    fc.assert(
      fc.property(values, fc.boolean(), (found, absent) => {
        const series = summarizeHistory(withField(found, absent), { by: ['config.x'] }).evals[0]
          ?.series;
        const names = (series ?? []).map(({ name }) => name);
        expect(new Set(names).size).toBe(names.length);
        const distinct = new Set(found.map((x) => canonicalJson(x))).size + (absent ? 1 : 0);
        expect(series).toHaveLength(distinct);
        for (const { runs } of series ?? []) {
          expect(new Set(runs.map(identityOf)).size).toBe(1);
        }
      }),
      { seed: SEED, numRuns: CASES },
    );
  });

  it('has one series for each value of a label, and one for no label, with a name of its own', () => {
    const labelValues = fc.array(fc.oneof(fc.constantFrom(...TEXTS), fc.string()), {
      minLength: 1,
      maxLength: 5,
    });
    fc.assert(
      fc.property(labelValues, fc.boolean(), (found, absent) => {
        const runs = [
          ...found.map((model, i) => variant(`r${i}`, { labels: { model } })),
          ...(absent ? [variant('none', { labels: {} })] : []),
        ];
        const series = summarizeHistory(runs, { by: ['model'] }).evals[0]?.series;
        const names = (series ?? []).map(({ name }) => name);
        expect(new Set(names).size).toBe(names.length);
        expect(series).toHaveLength(new Set(found).size + (absent ? 1 : 0));
      }),
      { seed: SEED, numRuns: CASES },
    );
  });

  it('has a name of its own for each pair of two labels', () => {
    const pairs = fc.array(fc.tuple(fc.constantFrom(...TEXTS), fc.constantFrom(...TEXTS)), {
      minLength: 1,
      maxLength: 6,
    });
    fc.assert(
      fc.property(pairs, (found) => {
        const runs = found.map(([model, prompt], i) =>
          variant(`r${i}`, { labels: { model, prompt } }),
        );
        const series = summarizeHistory(runs, { by: ['model', 'prompt'] }).evals[0]?.series;
        const names = (series ?? []).map(({ name }) => name);
        expect(new Set(names).size).toBe(names.length);
        expect(series).toHaveLength(new Set(found.map((pair) => JSON.stringify(pair))).size);
      }),
      { seed: SEED, numRuns: CASES },
    );
  });

  it('pairs only the runs of one value, and lists each series once, with a name of its own', () => {
    fc.assert(
      fc.property(values, values, (inBase, inHead) => {
        const baseRuns = withField(inBase, false);
        const headRuns = withField(inHead, false).map((run) => ({
          ...run,
          runId: `h${run.runId}`,
        }));
        const result = compareRuns(baseRuns, headRuns, { by: ['config.x'] });
        const identity = new Map(
          [...baseRuns, ...headRuns].map((run) => [run.runId, identityOf(run)]),
        );
        for (const { base: before, head: after } of result.evals) {
          expect(identity.get(before.runId)).toBe(identity.get(after.runId));
        }
        const distinct = new Set([...inBase, ...inHead].map((x) => canonicalJson(x)));
        expect(result.evals.length + result.notCompared.length).toBe(distinct.size);
        const names = [...result.evals, ...result.notCompared].map(({ key }) => key.join(' · '));
        expect(new Set(names).size).toBe(names.length);
      }),
      { seed: SEED, numRuns: CASES },
    );
  });
});

describe('compareRuns: a series is paired with the series of the same value only', () => {
  const comparison = (evalName: string, by: string[]) =>
    compareRuns(runsOf(base, evalName), runsOf(head, evalName), { by });

  it('pairs each kind of value with its own runs, and finds the regression of each series', () => {
    const result = comparison('kinds', ['config.x']);
    const paired = Object.fromEntries(
      result.evals.map(({ key, base: before, head: after }) => [
        key.join(' · '),
        [before.runId, after.runId],
      ]),
    );
    expect(paired).toEqual({
      '1': bothIds('kinds/number'),
      '"1"': bothIds('kinds/number-text'),
      null: bothIds('kinds/null'),
      '"null"': bothIds('kinds/null-text'),
      '-': bothIds('kinds/absent'),
      '"-"': bothIds('kinds/dash'),
    });
    expect(result.notCompared).toEqual([]);
    // In head, the runs of the number 1, of null and of the missing value break case b. The runs
    // that read like them pass, and they are later, so a merged series would show no regression.
    const regressed = result.evals.filter(({ regression }) => regression);
    expect(regressed.map(({ key }) => key.join(' · ')).sort()).toEqual(['-', '1', 'null']);
    expect(result.regressed).toBe(true);
  });

  it('does not pair a run of one value with a run of the value that reads like it', () => {
    const result = comparison('split', ['config.x']);
    expect(result.evals).toEqual([]);
    expect(result.regressed).toBe(false);
    expect(
      Object.fromEntries(result.notCompared.map(({ key, base: b, head: h }) => [key[0], [b, h]])),
    ).toEqual({ null: ['completed', 'none'], '"null"': ['none', 'completed'] });
  });

  it('does not pair a label "-" with a run that has no label', () => {
    const labeled = runsOf(base, 'labels').filter(({ labels: { model } }) => model === '-');
    const unlabeled = runsOf(head, 'labels').filter(({ labels }) => !('model' in labels));
    const result = compareRuns(labeled, unlabeled, { by: ['model'] });
    expect(result.evals).toEqual([]);
    expect(
      Object.fromEntries(result.notCompared.map(({ key, base: b, head: h }) => [key[0], [b, h]])),
    ).toEqual({ '"-"': ['completed', 'none'], '-': ['none', 'completed'] });
  });

  it('pairs configs that have one short hash by their full hashes', () => {
    const result = comparison('hashes', ['config']);
    expect(
      Object.fromEntries(
        result.evals.map(({ key, base: before, head: after }) => [
          key.join(' · '),
          [before.runId, after.runId],
        ]),
      ),
    ).toEqual({
      [HASH_A]: bothIds('hashes/a'),
      [HASH_B]: bothIds('hashes/b'),
      [HASH_C]: bothIds('hashes/c'),
      '-': bothIds('hashes/none'),
    });
    expect(result.evals.filter(({ regression }) => regression).map(({ key }) => key)).toEqual([
      [HASH_A],
    ]);
    // The base run of the first config and the head run of the second config are not a pair.
    const crossed = compareRuns(
      runsOf(base, 'hashes').filter(({ configHash }) => configHash === HASH_A),
      runsOf(head, 'hashes').filter(({ configHash }) => configHash === HASH_B),
      { by: ['config'] },
    );
    expect(crossed.evals).toEqual([]);
    expect(crossed.notCompared.map(({ key }) => key)).toEqual([[HASH_A], [HASH_B]]);
  });

  describe('a side with several completed runs of one series', () => {
    /** Completed runs of one series, a minute apart, with the changes. */
    const side = (runIds: string[], change: Partial<HistoryRun>) =>
      runIds.map((runId, i) =>
        variant(runId, { time: `2026-10-04T10:0${i}:00.000Z`, completed: true, ...change }),
      );

    it.each([
      ['a label "-"', { labels: { model: '-' } }, '-'],
      ['an empty label', { labels: { model: '' } }, '""'],
    ])('compares the latest run when the runs have %s, which is a value', (_name, change, key) => {
      const result = compareRuns(
        side(['a1', 'a2', 'a3'], change),
        side(['b1', 'b2', 'b3'], change),
      );
      expect(result.evals.map((e) => [e.key, e.base.runId, e.head.runId, e.base.runs])).toEqual([
        [[key], 'a3', 'b3', 3],
      ]);
    });

    it('stops the comparison when no run has a value for the name', () => {
      const run = () =>
        compareRuns(side(['a1', 'a2'], { labels: {} }), side(['b1'], { labels: {} }));
      expect(run).toThrow(/cannot choose a run: .*no run has a value for the label model/s);
    });

    it('does not stop when the runs have a value for one of two names', () => {
      const labels = { model: 'gpt-5.2' };
      const result = compareRuns(side(['a1', 'a2'], { labels }), side(['b1', 'b2'], { labels }), {
        by: ['model', 'prompt'],
      });
      expect(result.evals.map(({ key }) => key)).toEqual([['gpt-5.2', '-']]);
    });
  });
});

describe('trialkit report and compare: every format shows the names that tell series apart', () => {
  /** Runs `main` and keeps what it writes. */
  async function cli(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const output = { stdout: '', stderr: '' };
    const code = await main(argv, {
      stdout: (text) => {
        output.stdout += text;
      },
      stderr: (text) => {
        output.stderr += text;
      },
    });
    return { code, ...output };
  }

  const ENTITIES: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', '#39': "'" };
  const unescapeHtml = (text: string) =>
    text.replace(/&(quot|amp|lt|gt|#39);/g, (_match, entity: string) => ENTITIES[entity] ?? entity);

  /** The names of the series that a report of the eval shows, in the format. */
  async function reportNames(
    format: 'json' | 'markdown' | 'html',
    evalName: string,
    by: string,
  ): Promise<string[]> {
    const args = ['report', baseDir, '--eval', evalName, '--by', by];
    if (format === 'html') {
      const out = join(dir, `${evalName}.html`);
      expect((await cli(...args, '--out', out)).code).toBe(0);
      const page = await readFile(out, 'utf8');
      const spans = [...page.matchAll(/<span class="series">.*?<span>(.*?)<\/span><\/span>/gs)];
      return [...new Set(spans.map((span) => unescapeHtml(span[1] ?? '')))].sort();
    }
    const { code, stdout } = await cli(...args, '--format', format);
    expect(code).toBe(0);
    if (format === 'json') {
      const series: { name: string }[] = JSON.parse(stdout).evals[0].series;
      return series.map(({ name }) => name).sort();
    }
    // The first table is the per-series report table; later tables can repeat the names.
    const table = stdout.match(/^\| Series \|.*(?:\n\|.*)*$/m)?.[0] ?? '';
    const rows = table.split('\n');
    return rows
      .slice(2)
      .map((row) => row.slice(2).split(' | ')[0] ?? '')
      .sort();
  }

  /** The names of the series that a comparison of the eval shows, in the format. */
  async function comparedNames(
    format: 'text' | 'markdown' | 'json',
    evalName: string,
    by: string,
  ): Promise<string[]> {
    const args = ['compare', baseDir, headDir, '--eval', evalName, '--by', by, '--format', format];
    const { stdout } = await cli(...args);
    if (format === 'json') {
      const evals: { key: string[] }[] = JSON.parse(stdout).evals;
      return evals.map(({ key }) => key.join(' · ')).sort();
    }
    const headings = format === 'text' ? /^(.+)\n-{3,}$/gm : /^### (.+)$/gm;
    return [...stdout.matchAll(headings)]
      .map((match) => match[1] ?? '')
      .filter((heading) => heading.startsWith(`${evalName} · `))
      .map((heading) => heading.slice(evalName.length + 3))
      .sort();
  }

  const KINDS = ['1', '"1"', 'null', '"null"', '-', '"-"'].sort();
  const PLAIN = ['gpt-5.2', 'low', '12', 'null', '1', '-'].sort();

  it.each(['json', 'markdown', 'html'] as const)(
    'shows six values of a config field by six names in the %s report',
    async (format) => {
      expect(await reportNames(format, 'kinds', 'config.x')).toEqual(KINDS);
      expect(await reportNames(format, 'plain', 'config.x')).toEqual(PLAIN);
    },
  );

  it.each(['text', 'markdown', 'json'] as const)(
    'shows six values of a config field by six names in the %s comparison',
    async (format) => {
      expect(await comparedNames(format, 'kinds', 'config.x')).toEqual(KINDS);
      expect(await comparedNames(format, 'plain', 'config.x')).toEqual(PLAIN);
    },
  );

  it.each(['json', 'markdown', 'html'] as const)(
    'shows a label "-", an empty label and no label by three names in the %s report',
    async (format) => {
      expect(await reportNames(format, 'labels', 'model')).toEqual(
        ['-', '"-"', '""', 'gpt-5.2'].sort(),
      );
    },
  );

  it.each(['json', 'markdown', 'html'] as const)(
    'shows two configs that have one short hash by their full hashes in the %s report',
    async (format) => {
      expect(await reportNames(format, 'hashes', 'config')).toEqual(
        [HASH_A, HASH_B, HASH_C, '-'].sort(),
      );
      expect(await reportNames(format, 'distinct', 'config')).toEqual(
        [shown(configHashOf({ n: 1 })), shown(configHashOf({ n: 2 }))].sort(),
      );
    },
  );

  it('names the series that regressed in the message of --fail-on-regression', async () => {
    const args = ['compare', baseDir, headDir, '--eval', 'kinds', '--by', 'config.x'];
    const run = await cli(...args, '--fail-on-regression');
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('trialkit: regression in 3 evals:');
    for (const name of ['1', 'null', '-']) expect(run.stderr).toContain(`\n- kinds · ${name}: `);
    for (const name of ['"1"', '"null"', '"-"'])
      expect(run.stderr).not.toContain(`kinds · ${name}`);
  });

  it('lists the series that only one side has by names that tell them apart', async () => {
    const run = await cli('compare', baseDir, headDir, '--eval', 'split', '--by', 'config.x');
    expect(run.code).toBe(1);
    for (const text of [run.stdout, run.stderr]) {
      expect(text).toContain('- split · null: no run in head');
      expect(text).toContain('- split · "null": no run in base');
    }
  });
});
