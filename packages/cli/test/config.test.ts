import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '@trialkit/core/util';
import { describe, expect, it } from 'vitest';
import {
  type CompareOptions,
  type Comparison,
  compareRuns,
  type Difference,
  type History,
  type HistoryRun,
  type HistorySummary,
  readHistory,
  readTrials,
  renderComparison,
  renderReport,
  summarizeHistory,
} from '../src/index.js';
import { fieldText } from '../src/value.js';
import { type Sides, withClock } from './compare-history.js';
import {
  CANDIDATE,
  CANDIDATE_PROMPT,
  CANDIDATE_SCHEMA,
  type ConfigHistoryIds,
  type ConfigSidesIds,
  configHashOf,
  PRODUCTION,
  PRODUCTION_SCHEMA,
  SYSTEM_PROMPT,
  shortHashOf,
  writeConfigHistory,
  writeConfigSides,
  writeStarted,
} from './config-history.js';
import { useFixtures } from './fixtures.js';
import { record } from './history.js';

/** The rows of `spec/fixtures/config-hash.json`: the configs that every writer records, with their hashes. */
const SPEC_CONFIGS: {
  cases: { why: string; config: Record<string, unknown>; configHash: string }[];
} = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../../spec/fixtures/config-hash.json', import.meta.url)),
    'utf8',
  ),
);

let dir: string;
let ids: ConfigHistoryIds;
let history: History;
let sides: Sides & { ids: ConfigSidesIds };
let base: History;
let head: History;
/** A run with an empty config. */
let emptyConfig: History;
/** A run of production whose file has the hash of its config and not the config. */
let hashOnly: History;

useFixtures('trialkit-config-', async (made) => {
  dir = made;
  ({ ids } = await writeConfigHistory(join(dir, 'history')));
  history = await readHistory([join(dir, 'history')]);
  sides = await writeConfigSides(join(dir, 'sides'));
  base = await readHistory([sides.base]);
  head = await readHistory([sides.head]);

  const empty = join(dir, 'empty-config');
  await withClock(() =>
    record(empty, {
      time: '2026-10-01T10:00:00.000Z',
      labels: {},
      script: { a: ['pass'] },
      config: {},
    }),
  );
  emptyConfig = await readHistory([empty]);

  // A writer that keeps the config out of its files still records which config ran.
  const source = runOf(history, ids.prod1).file;
  const lines = (await readFile(source, 'utf8')).trim().split('\n');
  const started = JSON.parse(lines[0] ?? '');
  delete started.config;
  const redacted = join(dir, 'hash-only');
  await mkdir(redacted);
  await writeFile(
    join(redacted, basename(source)),
    [JSON.stringify(started), ...lines.slice(1)].join('\n'),
  );
  hashOnly = await readHistory([redacted]);
});

function runOf(from: History, runId: string): HistoryRun {
  const found = from.runs.find((run) => run.runId === runId);
  if (!found) throw new Error(`run ${runId} was not read`);
  return found;
}

/** `sha256:` and 12 hex digits of the hash of the config, then `…`: the label of a series by config. */
const short = (config: Record<string, unknown>) => `${configHashOf(config).slice(0, 19)}…`;

/** The run ids of each series of the eval `triage`, by series name, oldest run first. */
function seriesRuns(summary: HistorySummary): Record<string, string[]> {
  const triage = summary.evals.find((e) => e.name === 'triage');
  return Object.fromEntries(
    (triage?.series ?? []).map((series) => [series.name, series.runs.map((run) => run.runId)]),
  );
}

/** The comparison of one eval of the two sides, runs paired by the model label. */
function compareEval(name: string, options?: CompareOptions): Comparison {
  const only = (from: History) => from.runs.filter((run) => run.evalName === name);
  return compareRuns(only(base), only(head), options);
}

/** The differences of the first eval that are about the config. */
function configDifferences(comparison: Comparison): Difference[] {
  return (comparison.evals[0]?.differences ?? []).filter(({ kind }) => kind === 'config');
}

describe('readHistory: the config of a run', () => {
  it('reads config and configHash as the writer recorded them, keys in the order of the caller', () => {
    expect(history.warnings).toEqual([]);
    const prod1 = runOf(history, ids.prod1);
    expect(prod1.config).toEqual(PRODUCTION);
    expect(Object.keys(prod1.config ?? {})).toEqual(Object.keys(PRODUCTION));
    expect(prod1.configHash).toBe(configHashOf(PRODUCTION));
    // The same config with its fields in the other order has the same hash.
    const prod2 = runOf(history, ids.prod2);
    expect(Object.keys(prod2.config ?? {})).toEqual(Object.keys(PRODUCTION).reverse());
    expect(prod2.configHash).toBe(prod1.configHash);
    expect(runOf(history, ids.cand1).configHash).toBe(configHashOf(CANDIDATE));
  });

  it('has neither field for a run that recorded no config', () => {
    const old = runOf(history, ids.old);
    expect(old).not.toHaveProperty('config');
    expect(old).not.toHaveProperty('configHash');
  });

  it('reads an empty config as a config', () => {
    expect(emptyConfig.warnings).toEqual([]);
    expect(emptyConfig.runs.map(({ config, configHash }) => ({ config, configHash }))).toEqual([
      { config: {}, configHash: configHashOf({}) },
    ]);
  });

  it('reads a run that has a hash and no config', () => {
    expect(hashOnly.warnings).toEqual([]);
    expect(hashOnly.runs).toHaveLength(1);
    expect(hashOnly.runs[0]).not.toHaveProperty('config');
    expect(hashOnly.runs[0]?.configHash).toBe(configHashOf(PRODUCTION));
  });

  it.each(SPEC_CONFIGS.cases.map((row) => [row.why, row] as const))(
    'reads each config that the spec records, with its hash: %s',
    async (_why, row) => {
      // The rows are what every writer records for a config, in TypeScript and in Python.
      const file = join(dir, `spec-${createHash('sha256').update(row.why).digest('hex')}.jsonl`);
      await writeStarted(file, { config: row.config, configHash: row.configHash });
      const { runs, warnings } = await readHistory([file]);
      expect(warnings).toEqual([]);
      expect(runs[0]?.config).toEqual(row.config);
      expect(Object.keys(runs[0]?.config ?? {})).toEqual(Object.keys(row.config));
      expect(runs[0]?.configHash).toBe(row.configHash);
    },
  );

  it.each([
    ['config-string', { config: 'gpt-5.2' }, 'invalid config: not an object'],
    ['config-list', { config: ['gpt-5.2'] }, 'invalid config: not an object'],
    ['config-null', { config: null }, 'invalid config: not an object'],
    [
      'config-lone-surrogate',
      { config: { note: '\ud800' } },
      'invalid config: canonicalJson: a string has a lone surrogate',
    ],
    ['hash-number', { configHash: 7 }, 'invalid configHash'],
    ['hash-empty', { configHash: '' }, 'invalid configHash'],
  ])('skips a run with an invalid RunStarted (%s), and says why', async (name, started, reason) => {
    const file = join(dir, `invalid-${name}.jsonl`);
    await writeStarted(file, started);
    const { runs, warnings } = await readHistory([file]);
    expect(runs).toEqual([]);
    expect(warnings).toEqual([
      `${file}: line 1: RunStarted: ${reason}; skipped`,
      `${file}: run r1 has no RunStarted event; skipped`,
    ]);
  });

  it('shows null and false as values of a field, and not as a missing value', () => {
    const run = runOf(history, ids.prod1);
    const summary = summarizeHistory([{ ...run, config: { stop: null, stream: false } }], {
      by: ['config.stop', 'config.stream', 'config.nope'],
    });
    expect(summary.evals[0]?.series.map((series) => series.name)).toEqual(['null · false · -']);
  });
});

describe('summarizeHistory: series by config', () => {
  it('makes a series per configHash, labeled with its short hash, whatever the order of the keys', () => {
    const summary = summarizeHistory(history.runs, { by: ['config'] });
    const legacy = { model: 'gpt-4.1', systemPrompt: 'Classify the ticket.' };
    expect(seriesRuns(summary)).toEqual({
      '-': [ids.old],
      [short(legacy)]: [ids.legacy],
      [short(PRODUCTION)]: [ids.prod1, ids.prod2],
      [short({ ...PRODUCTION, effort: 'high' })]: [ids.shared],
      [short(CANDIDATE)]: [ids.cand1, ids.cand2],
    });
    const production = summary.evals[0]?.series.find(({ name }) => name === short(PRODUCTION));
    expect(production?.key).toEqual([short(PRODUCTION)]);
    expect(summary.by).toEqual(['config']);
  });

  it('makes a series per value of the fields in `by`, and `-` for a run without the field', () => {
    const summary = summarizeHistory(history.runs, { by: ['config.model', 'config.effort'] });
    expect(seriesRuns(summary)).toEqual({
      '- · -': [ids.old],
      'gpt-4.1 · -': [ids.legacy],
      'gpt-5.2 · low': [ids.prod1, ids.prod2],
      'gpt-5.2 · high': [ids.shared],
      'gpt-5.3 · high': [ids.cand1, ids.cand2],
    });
  });

  it('takes labels and config fields in one list', () => {
    const summary = summarizeHistory(history.runs, { by: ['env', 'config.effort'] });
    // `old` has no label and no config, and `legacy` has no `env` and no `effort`.
    expect(seriesRuns(summary)).toEqual({
      '- · -': [ids.old, ids.legacy],
      '- · high': [ids.shared],
      'prod · low': [ids.prod1, ids.prod2],
      'staging · high': [ids.cand1, ids.cand2],
    });
  });

  it('reads a nested field, and shows each kind of value as the reports show a config value', () => {
    const nameOf = (runId: string, name: string): string | undefined => {
      const summary = summarizeHistory(history.runs, { by: [name] });
      return summary.evals[0]?.series.find((s) => s.runs.some((r) => r.runId === runId))?.name;
    };
    const shown: [string, string][] = [
      ['config.model', 'gpt-5.2'],
      ['config.sampling.temperature', '0.2'],
      ['config.responseSchema.properties.priority.maximum', '4'],
      ['config.responseSchema.additionalProperties', 'false'],
      ['config.responseSchema.required', '["category","priority"]'],
      ['config.stop', '["###"]'],
      ['config.sampling', '{"temperature":0.2,"topP":1}'],
      // A text of more than 40 characters, or with a line break, shows as its short hash.
      ['config.systemPrompt', shortHashOf(SYSTEM_PROMPT)],
      ['config.firstPrompt', shortHashOf('Classify this ticket:\n\n{{ticket}}')],
      ['config.responseSchema', shortHashOf(canonicalJson(PRODUCTION_SCHEMA))],
    ];
    for (const [name, text] of shown) {
      expect([name, nameOf(ids.prod1, name)]).toEqual([name, text]);
    }
  });

  it('does not read through a list, a number or an inherited property: the value is missing', () => {
    const missing = [
      'config.stop.0',
      'config.stop.length',
      'config.sampling.temperature.value',
      'config.constructor',
      'config.toString',
      'config.__proto__',
      'config.nope',
      'config.responseSchema.nope.deeper',
    ];
    for (const name of missing) {
      const summary = summarizeHistory(history.runs, { by: [name] });
      const named = summary.evals[0]?.series.map((series) => series.name);
      expect([name, named?.filter((value) => value !== '-')]).toEqual([name, []]);
    }
  });
});

describe('fieldText', () => {
  it.each([
    ['a short string', 'gpt-5.2', 'gpt-5.2'],
    ['a string of 40 characters', 'x'.repeat(40), 'x'.repeat(40)],
    ['a number', 0.25, '0.25'],
    ['a flag', true, 'true'],
    ['null', null, 'null'],
    ['an empty list', [], '[]'],
    [
      'an object, with its keys sorted',
      { b: 1, a: [2, { d: 4, c: 3 }] },
      '{"a":[2,{"c":3,"d":4}],"b":1}',
    ],
    ['a string of 21 emoji: 21 characters, 42 UTF-16 units', '😀'.repeat(21), '😀'.repeat(21)],
  ])('shows %s as it is', (_name, value, text) => {
    expect(fieldText(value)).toBe(text);
  });

  it.each([
    ['a string of 41 characters', 'x'.repeat(41)],
    ['a string of 41 emoji', '😀'.repeat(41)],
    ['a short string with a line break', 'Be brief.\nAnswer in JSON.'],
    ['a short string with a carriage return', 'a\rb'],
    ['a list whose JSON has 43 characters', Array.from({ length: 14 }, () => 12)],
  ])('shows %s as its short hash', (_name, value) => {
    const text = typeof value === 'string' ? value : canonicalJson(value);
    expect(fieldText(value)).toBe(shortHashOf(text));
    expect(fieldText(value)).toMatch(/^sha256:[0-9a-f]{12}…$/);
  });
});

describe('compareRuns: the config of the two runs', () => {
  it('lists each field that differs, in the order of the head config, then the fields that only the base has', () => {
    const result = compareEval('changed');
    expect(configDifferences(result)).toEqual([
      { kind: 'config', name: 'model', base: 'gpt-5.2', head: 'gpt-5.3' },
      { kind: 'config', name: 'effort', base: 'low', head: 'high' },
      {
        kind: 'config',
        name: 'systemPrompt',
        base: shortHashOf(SYSTEM_PROMPT),
        head: shortHashOf(CANDIDATE_PROMPT),
      },
      {
        kind: 'config',
        name: 'responseSchema',
        base: shortHashOf(canonicalJson(PRODUCTION_SCHEMA)),
        head: shortHashOf(canonicalJson(CANDIDATE_SCHEMA)),
      },
      {
        kind: 'config',
        name: 'sampling',
        base: '{"temperature":0.2,"topP":1}',
        head: '{"temperature":0.7,"topP":1}',
      },
      { kind: 'config', name: 'maxOutputTokens', base: '-', head: '400' },
      { kind: 'config', name: 'stop', base: '["###"]', head: '-' },
    ]);
    // Nothing else differs, and `firstPrompt`, which has the same value in both runs, is not listed.
    expect(result.evals[0]?.differences).toEqual(configDifferences(result));
  });

  it('lists nothing for two configs that differ in the order of their keys only', () => {
    const { base: baseId, head: headId } = sides.ids.unchanged;
    expect(compareEval('unchanged').evals[0]?.differences).toEqual([]);
    expect(runOf(head, headId).configHash).toBe(runOf(base, baseId).configHash);
    expect(Object.keys(runOf(head, headId).config ?? {})).not.toEqual(
      Object.keys(runOf(base, baseId).config ?? {}),
    );
  });

  it('lists the config hash when a run has no config to compare field by field', () => {
    expect(configDifferences(compareEval('adopted'))).toEqual([
      { kind: 'config', name: 'hash', base: '-', head: short(CANDIDATE) },
    ]);
    expect(configDifferences(compareEval('dropped'))).toEqual([
      { kind: 'config', name: 'hash', base: short(PRODUCTION), head: '-' },
    ]);
  });

  it('lists nothing when neither run has a config', () => {
    const old = runOf(history, ids.old);
    const later = { ...old, runId: 'later', time: '2026-09-21T10:00:00.000Z' };
    const result = compareRuns([old], [later], { by: [] });
    expect(result.evals).toHaveLength(1);
    expect(result.evals[0]?.differences).toEqual([]);
  });

  it('compares the fields of two configs that have no hash, and a field that is null or empty', () => {
    const { configHash: _hash, ...bare } = runOf(base, sides.ids.changed.base);
    const withConfig = (runId: string, config: Record<string, unknown>): HistoryRun => ({
      ...bare,
      runId,
      config,
    });
    const result = compareRuns(
      [withConfig('before', { note: null, effort: 'low', tools: [] })],
      [withConfig('after', { effort: 'low', empty: {} })],
      { by: [] },
    );
    expect(configDifferences(result)).toEqual([
      { kind: 'config', name: 'empty', base: '-', head: '{}' },
      { kind: 'config', name: 'note', base: 'null', head: '-' },
      { kind: 'config', name: 'tools', base: '[]', head: '-' },
    ]);
  });

  it('takes an empty config as a config: every field of the other one is new', () => {
    const run = runOf(head, sides.ids.changed.head);
    const result = compareRuns(
      [{ ...run, runId: 'before', config: {} }],
      [{ ...run, runId: 'after', config: { effort: 'high' } }],
      {
        by: [],
      },
    );
    expect(configDifferences(result)).toEqual([
      { kind: 'config', name: 'effort', base: '-', head: 'high' },
    ]);
  });

  it('does not read an inherited property as a field of the config', () => {
    const run = runOf(head, sides.ids.changed.head);
    const result = compareRuns(
      [{ ...run, runId: 'before', config: { effort: 'low' } }],
      [{ ...run, runId: 'after', config: { effort: 'low', constructor: 'x' } }],
      { by: [] },
    );
    expect(configDifferences(result)).toEqual([
      { kind: 'config', name: 'constructor', base: '-', head: 'x' },
    ]);
  });

  describe('a field whose two values would show the same text', () => {
    /** The config differences of two runs that have the configs, and no hash. */
    const fields = (before: Record<string, unknown>, after: Record<string, unknown>) => {
      const { configHash: _hash, ...bare } = runOf(head, sides.ids.changed.head);
      return configDifferences(
        compareRuns(
          [{ ...bare, runId: 'before', config: before }],
          [{ ...bare, runId: 'after', config: after }],
          { by: [] },
        ),
      );
    };
    const field = (was: string, now: string) => [
      { kind: 'config', name: 'x', base: was, head: now },
    ];

    it.each<[string, Record<string, unknown>, Record<string, unknown>, string, string]>([
      ['null and the string "null"', { x: null }, { x: 'null' }, 'null', '"null"'],
      ['the string "null" and null', { x: 'null' }, { x: null }, '"null"', 'null'],
      ['the number 1 and the string "1"', { x: 1 }, { x: '1' }, '1', '"1"'],
      ['a list and the string of its JSON', { x: [1] }, { x: '[1]' }, '[1]', '"[1]"'],
      ['no field and the string "-"', {}, { x: '-' }, '-', '"-"'],
      ['the string "-" and no field', { x: '-' }, {}, '"-"', '-'],
      ['an empty string and no field', { x: '' }, {}, '""', '-'],
    ])('shows %s apart', (_name, before, after, was, now) => {
      expect(fields(before, after)).toEqual(field(was, now));
    });

    it('shows a value as it is when the other text differs, and lists no difference for the same value', () => {
      expect(fields({ x: 'null' }, { x: 'low' })).toEqual(field('null', 'low'));
      expect(fields({ x: 'low' }, { x: 'high' })).toEqual(field('low', 'high'));
      expect(fields({ x: '-' }, { x: '' })).toEqual(field('-', '""'));
      for (const config of [{ x: 'null' }, { x: null }, {}, { x: { b: 1, a: 2 } }]) {
        expect(fields(config, config)).toEqual([]);
      }
      // The order of the keys is no difference.
      expect(fields({ x: { b: 1, a: 2 } }, { x: { a: 2, b: 1 } })).toEqual([]);
    });

    it('shows a long string next to a long value that has the same text as two values', () => {
      const list = Array.from({ length: 30 }, (_, i) => i);
      const [only, ...rest] = fields({ x: list }, { x: canonicalJson(list) });
      expect(rest).toEqual([]);
      // Both would show the short hash of one text. The list keeps its short hash.
      expect(only?.base).toBe(shortHashOf(canonicalJson(list)));
      expect(only?.head).not.toBe(only?.base);
    });

    it('writes the exact texts in the output', () => {
      const { configHash: _hash, ...bare } = runOf(head, sides.ids.changed.head);
      const result = compareRuns(
        [{ ...bare, runId: 'before', config: { x: null } }],
        [{ ...bare, runId: 'after', config: { x: 'null' } }],
        { by: [] },
      );
      for (const format of ['text', 'markdown'] as const) {
        expect(renderComparison(result, format)).toContain('Config that differs: x: null → "null"');
      }
    });
  });

  describe('the hash of runs that have no config', () => {
    const alike = `sha256:0123456789ab${'c'.repeat(52)}`;
    const other = `sha256:0123456789ab${'d'.repeat(52)}`;
    const far = `sha256:${'f'.repeat(64)}`;
    const cut = (full: string) => `${full.slice(0, 19)}…`;
    const hashes = (before: string | undefined, after: string | undefined) => {
      const { config: _config, configHash: _hash, ...bare } = runOf(head, sides.ids.changed.head);
      const withHash = (configHash: string | undefined): HistoryRun => ({
        ...bare,
        ...(configHash === undefined ? {} : { configHash }),
      });
      return configDifferences(
        compareRuns(
          [{ ...withHash(before), runId: 'before' }],
          [{ ...withHash(after), runId: 'after' }],
          { by: [] },
        ),
      );
    };
    const hash = (was: string, now: string) => [
      { kind: 'config', name: 'hash', base: was, head: now },
    ];

    it('shows each hash in full when their first 12 digits are the same', () => {
      expect(hashes(alike, other)).toEqual(hash(alike, other));
    });

    it('shows each hash cut when the cut hashes differ, and `-` for no hash', () => {
      expect(hashes(alike, far)).toEqual(hash(cut(alike), cut(far)));
      expect(hashes(undefined, far)).toEqual(hash('-', cut(far)));
      expect(hashes(alike, undefined)).toEqual(hash(cut(alike), '-'));
      expect(hashes(alike, alike)).toEqual([]);
    });
  });

  it('does not make the runs not comparable: only a dataset change does', () => {
    const line = 'Config that differs: model: gpt-5.2 → gpt-5.3 · effort: low → high';
    for (const format of ['text', 'markdown'] as const) {
      const changed = renderComparison(compareEval('changed'), format);
      expect(changed).not.toContain('may not compare');
      expect(changed).toContain(line);
      const grown = renderComparison(compareEval('grown'), format);
      expect(grown).toContain('⚠ The runs may not compare:');
      expect(grown).toContain('- dataset hash: ');
      expect(grown).toContain(line);
    }
    const kinds = compareEval('grown').evals[0]?.differences.map(({ kind }) => kind);
    expect(kinds?.[0]).toBe('dataset');
    expect([...new Set(kinds)]).toEqual(['dataset', 'config']);
  });

  it('writes the config line after the runs, with each long value as its short hash, not its text', () => {
    const line = [
      'model: gpt-5.2 → gpt-5.3',
      'effort: low → high',
      `systemPrompt: ${shortHashOf(SYSTEM_PROMPT)} → ${shortHashOf(CANDIDATE_PROMPT)}`,
      `responseSchema: ${shortHashOf(canonicalJson(PRODUCTION_SCHEMA))} → ${shortHashOf(canonicalJson(CANDIDATE_SCHEMA))}`,
      'sampling: {"temperature":0.2,"topP":1} → {"temperature":0.7,"topP":1}',
      'maxOutputTokens: - → 400',
      'stop: ["###"] → -',
    ].join(' · ');
    const text = renderComparison(compareEval('changed'));
    expect(text).toContain(`\n- Config that differs: ${line}\n`);
    expect(text.indexOf('- Head: run')).toBeLessThan(text.indexOf('- Config that differs:'));
    // Markdown escapes the characters that it reads as syntax.
    const markdown = renderComparison(compareEval('changed'), 'markdown');
    expect(markdown).toContain(
      `\n- Config that differs: ${line.replace(/[\\`*_[\]<>|#~&]/g, '\\$&')}\n`,
    );
    for (const output of [text, markdown]) {
      for (const prompt of [SYSTEM_PROMPT, CANDIDATE_PROMPT]) {
        expect(output).not.toContain(prompt.slice(0, 60));
      }
    }
  });

  it('writes the config line before the labels that differ', () => {
    const result = compareRuns(
      history.runs.filter((run) => run.runId === ids.prod2),
      history.runs.filter((run) => run.runId === ids.cand2),
      { by: [] },
    );
    const text = renderComparison(result);
    expect(text).toContain('- Labels that differ: env prod → staging');
    expect(text.indexOf('- Config that differs:')).toBeLessThan(
      text.indexOf('- Labels that differ:'),
    );
  });

  it('keeps the config in the JSON of the comparison', () => {
    const json = JSON.parse(JSON.stringify(compareEval('changed')));
    expect(json.evals[0].differences[0]).toEqual({
      kind: 'config',
      name: 'model',
      base: 'gpt-5.2',
      head: 'gpt-5.3',
    });
  });
});

describe('compareRuns: pairing by config names', () => {
  it('pairs runs with the same config field, and names the pairing in words', () => {
    const result = compareRuns(base.runs, head.runs, { by: ['model', 'config.sampling.topP'] });
    expect(result.by).toEqual(['model', 'config.sampling.topP']);
    expect(result.evals.map((e) => [e.name, e.key])).toEqual([
      ['changed', ['openai:gpt-5.2', '1']],
      ['grown', ['openai:gpt-5.2', '1']],
      ['unchanged', ['openai:gpt-5.2', '1']],
    ]);
    // `adopted` and `dropped` have no config on one side, so the field is `-` there: no pair.
    const unpaired = result.notCompared.map((s) => `${s.name} ${s.key.at(-1)}`).sort();
    expect(unpaired).toEqual(['adopted -', 'adopted 1', 'dropped -', 'dropped 1']);
    const text = renderComparison(result, 'markdown');
    expect(text).toContain(
      'Runs are paired by eval name and by the label model and the config field sampling.topP.',
    );
    expect(text).toContain('\n### changed · openai:gpt-5.2 · 1\n');
  });

  it('does not pair runs of two configs by their hash', () => {
    const result = compareRuns(base.runs, head.runs, { by: ['config'] });
    expect(result.evals.map((e) => e.name)).toEqual(['unchanged']);
    const rows = result.notCompared.map((s) => `${s.name}: base ${s.base}, head ${s.head}`).sort();
    expect(rows).toEqual([
      'adopted: base completed, head none',
      'adopted: base none, head completed',
      'changed: base completed, head none',
      'changed: base none, head completed',
      'dropped: base completed, head none',
      'dropped: base none, head completed',
      'grown: base completed, head none',
      'grown: base none, head completed',
    ]);
    expect(renderComparison(result)).toContain('Runs are paired by eval name and by the config.');
  });

  it.each([
    [['model'], 'by the label model.'],
    [['model', 'prompt'], 'by the labels model, prompt.'],
    [['config'], 'by the config.'],
    [['config.model'], 'by the config field model.'],
    [['config.model', 'config.effort'], 'by the config fields model, effort.'],
    [
      ['env', 'config', 'config.effort'],
      'by the label env and the config and the config field effort.',
    ],
  ])('writes the names %j in words', (by, words) => {
    expect(renderComparison(compareRuns(base.runs, head.runs, { by }))).toContain(
      `Runs are paired by eval name and ${words}`,
    );
  });

  it('stops for runs that no name tells apart, and advises the config fields', () => {
    const production = history.runs.filter((run) => [ids.prod1, ids.prod2].includes(run.runId));
    const candidate = history.runs.filter((run) => run.runId === ids.cand1);
    // A field that no run has tells nothing, whatever the labels say.
    const unlabeled = production.map((run) => ({ ...run, labels: {} }));
    const stop = () => compareRuns(unlabeled, candidate, { by: ['config.nope'] });
    expect(stop).toThrow(/no run has a value for the config field nope/);
    expect(stop).toThrow(/or choose other names with --by, for example config\.model/);
    // The same runs are told apart by a field that they have.
    expect(() => compareRuns(unlabeled, candidate, { by: ['config.model'] })).not.toThrow();
  });
});

describe('the run pages of the HTML report', () => {
  /** The markup of the page of a run: the pages are in the order of the runs of the summary. */
  const pageOf = (page: string, summary: HistorySummary, runId: string): string => {
    const runs = summary.evals.flatMap((e) => e.series.flatMap((s) => s.runs));
    const anchor = `run-${runs.findIndex((run) => run.runId === runId)}`;
    const start = page.indexOf(`<section class="run-page" id="${anchor}">`);
    if (start < 0) throw new Error(`the report has no page ${anchor}`);
    return page.slice(start, page.indexOf('</section>', start));
  };

  async function report(from: History): Promise<{ page: string; summary: HistorySummary }> {
    const summary = summarizeHistory(from.runs, { by: ['env'] });
    return { page: renderReport(summary, 'html', await readTrials(summary)), summary };
  }

  it('shows the config of a run behind a click, with its hash and each field', async () => {
    const { page, summary } = await report(history);
    const prod = pageOf(page, summary, ids.prod1);
    const hash = configHashOf(PRODUCTION);
    expect(prod).toContain(
      `<details class="config">\n<summary>Config <code title="${hash}">${hash.slice(0, 19)}…</code></summary>`,
    );
    // Closed when the page loads: there is no `open` attribute.
    expect(prod).not.toMatch(/<details class="config"[^>]* open/);
    for (const field of Object.keys(PRODUCTION)) {
      expect(prod).toContain(`<dt><code>${field}</code></dt>`);
    }
    expect(prod).toContain('<div class="text">gpt-5.2</div>');
    // A nested value is indented JSON.
    expect(prod).toContain('&quot;additionalProperties&quot;: false');
    // A long prompt shows its start, with a click for the rest.
    expect(SYSTEM_PROMPT.length).toBeGreaterThan(300);
    expect(prod).toContain(`Show all ${SYSTEM_PROMPT.length} characters`);
  });

  it('escapes the text of the config', async () => {
    const { page, summary } = await report(history);
    const prod = pageOf(page, summary, ids.prod1);
    expect(prod).toContain('internal &lt;ticket-id&gt; or the e-mail address');
    expect(prod).not.toContain('<ticket-id>');
  });

  it('shows no config for a run that recorded none', async () => {
    const { page, summary } = await report(history);
    expect(pageOf(page, summary, ids.old)).not.toContain('Config');
  });

  it('says that an empty config has no field', async () => {
    const { page } = await report(emptyConfig);
    expect(page).toContain('<details class="config">');
    expect(page).toContain('The config has no field.');
  });

  it('shows the hash of a run that has no config', async () => {
    const { page } = await report(hashOnly);
    const hash = configHashOf(PRODUCTION);
    expect(page).toContain(
      `<p class="muted">Config not recorded. Hash: <code title="${hash}">${hash.slice(0, 19)}…</code></p>`,
    );
    expect(page).not.toContain('<details class="config">');
  });
});
