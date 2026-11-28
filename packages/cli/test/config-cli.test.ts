import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { USAGE } from '../src/commands/args.js';
import { compareRuns, type History, readHistory, renderComparison } from '../src/index.js';
import { type Sides, withClock } from './compare-history.js';
import {
  CANDIDATE,
  CANDIDATE_PROMPT,
  type ConfigHistoryIds,
  type ConfigSidesIds,
  configHashOf,
  PRODUCTION,
  SYSTEM_PROMPT,
  shortHashOf,
  writeConfigHistory,
  writeConfigSides,
  writeStarted,
} from './config-history.js';
import { cli, FIXTURE_LIMIT_MS, useFixtures } from './helpers.js';
import { record, recordCutOff } from './history.js';

let dir: string;
let historyDir: string;
let ids: ConfigHistoryIds;
let history: History;
let sides: Sides & { ids: ConfigSidesIds };
/** The ids of the runs of the eval `values`, by the name of the value of `x` in `VALUES`. */
let valueIds: Record<string, string>;

/** A text of more than 40 characters: a report shows it as its short hash. */
const LONG = 'x'.repeat(60);

/**
 * One run of the eval `values` for each of these values of the config field `x`: values that a
 * selector can read as JSON or as a string. `look` is a string with the text of the short hash of
 * `long`.
 */
const VALUES: Record<string, unknown> = {
  null: null,
  nullText: 'null',
  number: 1,
  numberText: '1',
  true: true,
  trueText: 'true',
  list: ['###'],
  listText: '["###"]',
  object: { a: 1, b: 2 },
  low: 'low',
  quoted: '"low"',
  equals: 'b=c',
  empty: '',
  long: LONG,
  look: shortHashOf(LONG),
};

useFixtures('trialkit-config-cli-', async (made) => {
  dir = made;
  historyDir = join(dir, 'history');
  ({ ids } = await writeConfigHistory(historyDir));
  history = await readHistory([historyDir]);
  sides = await writeConfigSides(join(dir, 'sides'));
  valueIds = await writeValues(join(dir, 'values'));
  await withClock(() =>
    record(join(dir, 'value-reference'), {
      time: '2026-10-06T09:00:00.000Z',
      labels: {},
      evalName: 'values',
      script: { a: ['pass', 'pass', 'pass'] },
    }),
  );
});

/** Records one run of the eval `values` for each entry of `VALUES`, a minute apart. */
async function writeValues(valuesDir: string): Promise<Record<string, string>> {
  return withClock(async () => {
    const written: Record<string, string> = {};
    for (const [index, [name, x]] of Object.entries(VALUES).entries()) {
      written[name] = await record(valuesDir, {
        time: `2026-10-06T10:${String(index).padStart(2, '0')}:00.000Z`,
        labels: {},
        evalName: 'values',
        script: { a: ['pass', 'pass', 'pass'] },
        config: { x },
      });
    }
    return written;
  });
}

function valueId(name: string): string {
  const found = valueIds[name];
  if (found === undefined) throw new Error(`the fixture has no run of the value ${name}`);
  return found;
}

/** `sha256:` and 12 hex digits of a hash, then `…`: how the reports show it. */
const shown = (hash: string) => `${hash.slice(0, 19)}…`;

const PRODUCTION_HASH = configHashOf(PRODUCTION);
const CANDIDATE_HASH = configHashOf(CANDIDATE);

/** Compares the history with itself: the runs of the first config are base, the others head. */
const promote = (...flags: string[]) =>
  cli('compare', historyDir, historyDir, ...flags, '--format=json');

describe('trialkit report: config', () => {
  it('groups by the hash of the config, by fields of the config, and by labels and fields together', async () => {
    const byConfig = await cli('report', historyDir, '--by', 'config', '--format', 'json');
    expect(byConfig.code).toBe(0);
    const names = (stdout: string) =>
      JSON.parse(stdout).evals[0].series.map((s: { name: string }) => s.name);
    expect(names(byConfig.stdout)).toContain(shown(PRODUCTION_HASH));
    expect(names(byConfig.stdout)).toContain('-');
    // The runs in the JSON keep their config and its hash.
    const series = JSON.parse(byConfig.stdout).evals[0].series;
    const production = series.find((s: { name: string }) => s.name === shown(PRODUCTION_HASH));
    expect(production.runs.map((run: { configHash: string }) => run.configHash)).toEqual([
      PRODUCTION_HASH,
      PRODUCTION_HASH,
    ]);
    expect(production.runs[0].config).toEqual(PRODUCTION);

    const fields = await cli(
      'report',
      historyDir,
      '--by=config.model,config.effort',
      '--format=json',
    );
    expect(JSON.parse(fields.stdout).by).toEqual(['config.model', 'config.effort']);
    expect(names(fields.stdout).sort()).toEqual([
      '- · -',
      'gpt-4.1 · -',
      'gpt-5.2 · high',
      'gpt-5.2 · low',
      'gpt-5.3 · high',
    ]);

    const mixed = await cli(
      'report',
      historyDir,
      '--by',
      'env,config.effort',
      '--format',
      'markdown',
    );
    expect(mixed.stdout).toContain('Series by env · config.effort.');
    expect(mixed.stdout).toContain('\n| prod · low | ');
    expect(mixed.stdout).toContain('\n| staging · high | ');
  });

  it('shows the config on the page of a run in the HTML report', async () => {
    const out = join(dir, 'report', 'config.html');
    const { code } = await cli('report', historyDir, '--by', 'config.model', '--out', out);
    expect(code).toBe(0);
    const page = await readFile(out, 'utf8');
    // One page per run, and the pages of the runs that recorded a config have it.
    expect(page.match(/<section class="run-page"/g)).toHaveLength(7);
    expect(page.match(/<details class="config">/g)).toHaveLength(6);
  });

  it.each([['config.'], ['config..model'], ['model,config.']])(
    'exits 2 for --by %s, which names no field',
    async (by) => {
      const name = by.split(',').at(-1);
      const { code, stderr } = await cli('report', historyDir, '--by', by);
      expect(code).toBe(2);
      expect(stderr).toContain(
        `--by "${name}" needs a field name after "config.", for example config.model`,
      );
      expect(stderr).toContain('trialkit --help');
    },
  );

  it.each([['--base-config'], ['--head-config']])(
    'rejects %s, an option of compare',
    async (flag) => {
      const { code, stderr } = await cli('report', historyDir, flag, 'model=gpt-5.2');
      expect(code).toBe(2);
      expect(stderr).toContain(`${flag} is an option of compare, not of report`);
    },
  );
});

describe('trialkit compare: the config of two runs', () => {
  const compare = (...flags: string[]) => cli('compare', sides.base, sides.head, ...flags);

  it('shows the config that differs, in text, Markdown and JSON, and it is not a regression', async () => {
    const text = await compare('--eval', 'adopted', '--fail-on-regression');
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(`- Config that differs: hash: - → ${shown(CANDIDATE_HASH)}\n`);
    expect(text.stdout).toContain(
      'Gate passed. The paired case interval can miss smaller regressions.',
    );
    expect(text.stdout).not.toContain('may not compare');

    const markdown = await compare('--eval', 'changed', '--format', 'markdown');
    expect(markdown.stdout).toContain(
      '- Config that differs: model: gpt-5.2 → gpt-5.3 · effort: low → high · systemPrompt: ',
    );

    const json = await compare('--eval', 'changed', '--format=json');
    const [first] = JSON.parse(json.stdout).evals[0].differences;
    expect(first).toEqual({ kind: 'config', name: 'model', base: 'gpt-5.2', head: 'gpt-5.3' });
  });

  it('prints what the library prints', async () => {
    const baseRuns = (await readHistory([sides.base])).runs;
    const headRuns = (await readHistory([sides.head])).runs;
    const { stdout } = await compare();
    expect(stdout).toBe(renderComparison(compareRuns(baseRuns, headRuns)));
  });

  it('fails the gate for a case, not for the config', async () => {
    const { code, stderr } = await compare('--eval', 'changed', '--fail-on-regression');
    expect(code).toBe(1);
    expect(stderr).toContain(
      'quality regression; 1 case tagged regression changed from pass to fail (b)',
    );
    expect(stderr).not.toMatch(/config/i);
  });

  it('still warns when the dataset changed with the config', async () => {
    const { stdout } = await compare('--eval', 'grown');
    expect(stdout).toContain('⚠ The runs may not compare:');
    expect(stdout).toContain('- Config that differs: model: gpt-5.2 → gpt-5.3');
  });
});

describe('trialkit compare: candidate against production in one history', () => {
  it('compares the runs of two configs that a hash names, and ignores `config` in --by', async () => {
    const run = await promote(
      '--by',
      'config',
      '--base-config',
      PRODUCTION_HASH,
      '--head-config',
      CANDIDATE_HASH,
    );
    expect(run.code).toBe(0);
    const comparison = JSON.parse(run.stdout);
    // The latest completed run of each config stands for it.
    expect(comparison.by).toEqual([]);
    expect(comparison.evals).toHaveLength(1);
    const [triage] = comparison.evals;
    expect([triage.base.runId, triage.head.runId]).toEqual([ids.prod2, ids.cand2]);
    expect([triage.base.runs, triage.head.runs]).toEqual([2, 2]);
    const configs = triage.differences.filter((d: { kind: string }) => d.kind === 'config');
    expect(configs.map((d: { name: string }) => d.name)).toEqual([
      'model',
      'effort',
      'systemPrompt',
      'responseSchema',
      'sampling',
      'maxOutputTokens',
      'stop',
    ]);
  });

  it('gates the candidate: the case that regressed fails it', async () => {
    const flags = ['--by', 'config', '--base-config', PRODUCTION_HASH, '--head-config'];
    const bad = await cli(
      'compare',
      historyDir,
      historyDir,
      ...flags,
      CANDIDATE_HASH,
      '--fail-on-regression',
    );
    expect(bad.code).toBe(1);
    expect(bad.stdout).toContain('Config that differs: model: gpt-5.2 → gpt-5.3');
    expect(bad.stderr).toContain(
      'quality regression; 1 case tagged regression changed from pass to fail (b)',
    );
    // Another config of the history passes the same gate.
    const shared = { ...PRODUCTION, effort: 'high' };
    const good = await cli(
      'compare',
      historyDir,
      historyDir,
      ...flags,
      configHashOf(shared),
      '--fail-on-regression',
    );
    expect(good).toMatchObject({ code: 0, stderr: '' });
    expect(good.stdout).toContain(
      'Gate passed. The paired case interval can miss smaller regressions.',
    );
    expect(good.stdout).toContain('Config that differs: effort: low → high');
  });

  it.each([
    ['the start of a hash', PRODUCTION_HASH.slice(0, 15), CANDIDATE_HASH.slice(0, 15)],
    [
      'a short hash as a report shows it, with its …',
      shown(PRODUCTION_HASH),
      shown(CANDIDATE_HASH),
    ],
    ['a field and its value', 'model=gpt-5.2', 'model=gpt-5.3'],
    ['a nested field', 'responseSchema.additionalProperties=false', 'sampling.temperature=0.7'],
    ['a number or a list as its JSON', 'stop=["###"]', 'maxOutputTokens=400'],
    [
      'a long text as the short hash that the output shows',
      `systemPrompt=${shortHashOf(SYSTEM_PROMPT)}`,
      `systemPrompt=${shortHashOf(CANDIDATE_PROMPT)}`,
    ],
  ])('chooses a side by %s', async (_name, baseSelector, headSelector) => {
    // Each side names its effort too: repeating the option requires every match.
    const base = ['--base-config', baseSelector, '--base-config', 'effort=low'];
    const head = ['--head-config', headSelector, '--head-config', 'effort=high'];
    const run = await promote('--by', 'config', ...base, ...head);
    expect(run.code).toBe(0);
    const [triage] = JSON.parse(run.stdout).evals;
    expect([triage.base.runId, triage.head.runId]).toEqual([ids.prod2, ids.cand2]);
  });

  it('chooses the runs of one side, and takes every run of the other', async () => {
    const run = await promote(
      '--by',
      'config',
      '--base-config',
      'model=gpt-5.2',
      '--base-config',
      'effort=low',
    );
    expect(run.code).toBe(0);
    const [triage] = JSON.parse(run.stdout).evals;
    // The head side is the whole history, and its latest completed run is the candidate.
    expect([triage.base.runId, triage.head.runId]).toEqual([ids.prod2, ids.cand2]);
    expect([triage.base.runs, triage.head.runs]).toEqual([2, 7]);
  });

  it('keeps the other names of --by: the runs pair by the field, one pair per model', async () => {
    // Base: effort low, which only production has. Head: effort high, which `shared` has with the
    // model of production, and the candidate has with its own model.
    const run = await promote(
      '--by',
      'config.model',
      '--base-config',
      'effort=low',
      '--head-config',
      'effort=high',
    );
    expect(run.code).toBe(0);
    const comparison = JSON.parse(run.stdout);
    expect(comparison.by).toEqual(['config.model']);
    expect(comparison.evals.map((e: { key: string[] }) => e.key)).toEqual([['gpt-5.2']]);
    const [triage] = comparison.evals;
    expect([triage.base.runId, triage.head.runId]).toEqual([ids.prod2, ids.shared]);
    const configs = triage.differences.filter((d: { kind: string }) => d.kind === 'config');
    expect(configs).toEqual([{ kind: 'config', name: 'effort', base: 'low', head: 'high' }]);
    // The candidate has a model that production does not have.
    expect(comparison.notCompared).toEqual([
      {
        name: 'triage',
        key: ['gpt-5.3'],
        base: 'none',
        head: 'completed',
        failureCategories: [],
        errors: [],
        coverage: {
          baseline: 0,
          compared: 0,
          inputChanged: 0,
          removed: 0,
          added: 4,
          uncounted: 0,
          ratio: null,
          accepted: false,
        },
      },
    ]);
  });

  it('stops for runs that the model label cannot tell apart, as it does without the options', async () => {
    // The default is --by model, and these runs have no such label: two runs of production.
    const flags = ['--base-config', PRODUCTION_HASH, '--head-config', CANDIDATE_HASH];
    const run = await cli('compare', historyDir, historyDir, ...flags);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('trialkit: cannot choose a run:');
    expect(run.stderr).toContain('for example config.model');
  });

  // The options replace `config` in --by, because the sides differ in config on purpose. Without
  // them, `config` stays: the runs pair by the hash of the whole config.
  it('keeps `config` in --by when no side is chosen, so that the runs pair by the hash of the config', async () => {
    const byConfig = (evalName: string) =>
      cli('compare', sides.base, sides.head, '--eval', evalName, '--by', 'config', '--format=json');

    // Production has one hash on both sides, whatever the order of its fields.
    const same = await byConfig('unchanged');
    expect(same.code).toBe(0);
    const unchanged = JSON.parse(same.stdout);
    expect(unchanged.by).toEqual(['config']);
    expect(unchanged.evals.map((e: { key: string[] }) => e.key)).toEqual([
      [shown(PRODUCTION_HASH)],
    ]);

    // The configs of `changed` differ, so no run has a partner and nothing is compared.
    const other = await byConfig('changed');
    expect(other.code).toBe(1);
    const changed = JSON.parse(other.stdout);
    expect(changed.by).toEqual(['config']);
    expect(changed.evals).toEqual([]);
    expect(changed.notCompared).toHaveLength(2);
    expect(changed.notCompared).toEqual(
      expect.arrayContaining([
        {
          name: 'changed',
          key: [shown(CANDIDATE_HASH)],
          base: 'none',
          head: 'completed',
          failureCategories: [],
          errors: [],
          coverage: {
            baseline: 0,
            compared: 0,
            inputChanged: 0,
            removed: 0,
            added: 3,
            uncounted: 0,
            ratio: null,
            accepted: false,
          },
        },
        {
          name: 'changed',
          key: [shown(PRODUCTION_HASH)],
          base: 'completed',
          head: 'none',
          failureCategories: ['coverage'],
          errors: [],
          coverage: {
            baseline: 3,
            compared: 0,
            inputChanged: 0,
            removed: 3,
            added: 0,
            uncounted: 0,
            ratio: 0,
            accepted: false,
          },
        },
      ]),
    );
  });

  it('drops `config` from --by when a side is chosen, also when only one option chooses it', async () => {
    const run = await cli(
      'compare',
      historyDir,
      historyDir,
      '--by',
      'config',
      '--base-config',
      PRODUCTION_HASH,
      '--format=json',
    );
    expect(JSON.parse(run.stdout).by).toEqual([]);
  });

  it('writes the pairing in words', async () => {
    const run = await cli(
      'compare',
      historyDir,
      historyDir,
      '--by',
      'config,config.sampling.topP',
      '--base-config',
      PRODUCTION_HASH,
      '--head-config',
      CANDIDATE_HASH,
    );
    expect(run.stdout).toContain(
      'Runs are paired by eval name and by the config field sampling.topP.',
    );
  });

  describe('when no run has the config', () => {
    const hashes = () => [
      ...new Set(history.runs.flatMap(({ configHash }) => (configHash ? [shown(configHash)] : []))),
    ];

    it('exits 1, names the option and the configs that the side has', async () => {
      const run = await cli('compare', historyDir, historyDir, '--base-config', 'model=gpt-9');
      expect(run.code).toBe(1);
      expect(run.stdout).toBe('');
      expect(run.stderr).toBe(
        `trialkit: no run in ${historyDir} matches --base-config model=gpt-9; the config hashes are: ${hashes().join(', ')}\n`,
      );
    });

    it('names the eval and the side, and does not let --allow-missing-base hide it', async () => {
      const flags = ['--eval', 'triage', '--allow-missing-base', '--by='];
      const base = await cli(
        'compare',
        historyDir,
        historyDir,
        ...flags,
        '--base-config',
        'model=gpt-9',
      );
      expect(base.code).toBe(1);
      expect(base.stderr).toBe(
        `trialkit: no run of eval "triage" in ${historyDir} matches --base-config model=gpt-9; the config hashes are: ${hashes().join(', ')}\n`,
      );
      const head = await cli(
        'compare',
        historyDir,
        historyDir,
        ...flags,
        '--head-config',
        'effort=none',
      );
      expect(head.code).toBe(1);
      expect(head.stderr).toContain('matches --head-config effort=none;');
    });

    it('lists every option that was given, and says when no run has a config', async () => {
      const run = await cli(
        'compare',
        sides.base,
        sides.head,
        '--eval',
        'adopted',
        '--base-config',
        'model=gpt-5.2',
        '--base-config',
        'effort=low',
      );
      expect(run.code).toBe(1);
      expect(run.stderr).toBe(
        `trialkit: no run of eval "adopted" in ${sides.base} matches --base-config model=gpt-5.2 --base-config effort=low; no run has a config\n`,
      );
    });

    it('says that no run completed when only runs that did not complete have the config', async () => {
      const cutOff = join(dir, 'cut-off');
      await withClock(() =>
        recordCutOff(cutOff, {
          time: '2026-10-05T10:00:00.000Z',
          labels: {},
          evalName: 'triage',
          script: { a: ['pass', 'pass', 'pass'], b: ['pass', 'pass', 'pass'] },
          config: { model: 'gpt-6' },
        }),
      );
      const run = await cli('compare', historyDir, cutOff, '--head-config', 'model=gpt-6', '--by=');
      expect(run.code).toBe(1);
      // The reader also warns about the line where the file is cut off.
      expect(run.stderr).toContain('invalid JSON (the line is cut off');
      expect(run.stderr).toContain('no run in head completed');
    });
  });

  it('reads the history once when it is both paths, so a warning shows once', async () => {
    const broken = join(dir, 'broken-history');
    await mkdir(broken);
    await writeFile(join(broken, 'broken.jsonl'), 'not JSON\n');
    await writeStarted(join(broken, 'run.jsonl'), { configHash: PRODUCTION_HASH });
    const run = await cli('compare', broken, broken, '--by=');
    const warnings = run.stderr.split('\n').filter((line) => line.includes('broken.jsonl'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`warning: ${join(broken, 'broken.jsonl')}: line 1: invalid JSON`);
    // Two paths are two histories, each with its warnings.
    const copy = join(dir, 'broken-copy');
    await mkdir(copy);
    await writeFile(join(copy, 'broken.jsonl'), 'not JSON\n');
    const two = await cli('compare', broken, copy, '--by=');
    expect(two.stderr.split('\n').filter((line) => line.includes('broken.jsonl'))).toHaveLength(2);
  });

  describe('a hash that starts several configs', () => {
    it('exits 2 and asks for more digits, and a longer start works', async () => {
      const ambiguous = join(dir, 'ambiguous');
      await mkdir(ambiguous);
      const one = `sha256:ab12${'0'.repeat(60)}`;
      const two = `sha256:ab34${'0'.repeat(60)}`;
      await writeStarted(join(ambiguous, 'one.jsonl'), { configHash: one }, 'one');
      await writeStarted(join(ambiguous, 'two.jsonl'), { configHash: two }, 'two');
      const run = await cli('compare', ambiguous, ambiguous, '--base-config', 'sha256:ab');
      expect(run.code).toBe(2);
      expect(run.stderr).toContain(
        `--base-config sha256:ab matches 2 configs in ${ambiguous}: ${shown(one)}, ${shown(two)}. Give more digits.`,
      );
      expect(run.stderr).toContain('trialkit --help');
      const headRun = await cli('compare', ambiguous, ambiguous, '--head-config', 'sha256:ab');
      expect(headRun.stderr).toContain('--head-config sha256:ab matches 2 configs');
      // One config remains, and the runs have no case to compare: that is the next problem.
      const longer = await cli(
        'compare',
        ambiguous,
        ambiguous,
        '--head-config',
        'sha256:ab1',
        '--by=',
      );
      expect(longer.code).toBe(1);
      expect(longer.stderr).toContain('nothing was compared');
    });

    it('shows the hashes in full when their first 12 digits are the same, so that more digits can be chosen', async () => {
      const same = join(dir, 'same-short-hash');
      await mkdir(same);
      const one = `sha256:ab1200000000${'a'.repeat(52)}`;
      const two = `sha256:ab1200000000${'b'.repeat(52)}`;
      await writeStarted(join(same, 'one.jsonl'), { configHash: one }, 'one');
      await writeStarted(join(same, 'two.jsonl'), { configHash: two }, 'two');
      const run = await cli('compare', same, same, '--base-config', 'sha256:ab');
      expect(run.code).toBe(2);
      expect(run.stderr).toContain(
        `--base-config sha256:ab matches 2 configs in ${same}: ${one}, ${two}. Give more digits.`,
      );
      // The list of the configs that a side has shows them in full too, and lists both.
      const none = await cli('compare', same, same, '--base-config', 'model=gpt-9');
      expect(none.code).toBe(1);
      expect(none.stderr).toContain(`the config hashes are: ${one}, ${two}\n`);
    });
  });

  describe('an option that is not valid', () => {
    it.each([
      ['--base-config', 'model'],
      ['--base-config', '=gpt-5.2'],
      ['--head-config', '.model=x'],
      ['--head-config', 'model.=x'],
      ['--head-config', 'a..b=x'],
      ['--base-config', 'sha256:'],
      ['--base-config', 'sha256:xyz'],
      ['--head-config', 'sha256:ABC'],
      ['--head-config', ''],
    ])('exits 2 for %s %j', async (flag, value) => {
      const run = await cli('compare', historyDir, historyDir, `${flag}=${value}`);
      expect(run.code).toBe(2);
      expect(run.stderr).toContain(
        `${flag} must be a config hash (sha256: and its first digits) or <field>=<value>, got "${value}"`,
      );
      expect(run.stderr).toContain('trialkit --help');
      expect(run.stderr).toContain(
        'A <value> that is JSON means that JSON value (x=1 is the number 1, x="1" the string 1); any other <value> is a string (x=low).',
      );
    });

    it('exits 2 for an option without a value', async () => {
      const run = await cli('compare', historyDir, historyDir, '--base-config');
      expect(run.code).toBe(2);
      expect(run.stderr).toContain("Option '--base-config <value>' argument missing");
    });

    it('takes a value that has an equals sign: the field ends at the first one', async () => {
      const run = await cli('compare', historyDir, historyDir, '--head-config', 'a=b=c');
      expect(run.code).toBe(1);
      expect(run.stderr).toContain('matches --head-config a=b=c;');
    });

    it('exits 2 for a JSON value that no config can hold', async () => {
      const run = await cli('compare', historyDir, historyDir, '--base-config', 'x="\\ud800"');
      expect(run.code).toBe(2);
      expect(run.stderr).toContain(
        '--base-config x="\\ud800": the value is JSON that no config can hold',
      );
    });
  });

  it('describes the options in the usage', () => {
    for (const text of [
      '--base-config <match>',
      '--head-config <match>',
      'config.<path>',
      'a field of the config',
      // The rule for the value of <field>=<value>.
      'x=1 is the number 1',
      'x="1" is',
      'x=null is null',
      'x=low is the string low',
      'short hash',
    ]) {
      expect(USAGE).toContain(text);
    }
  });
});

describe('trialkit compare: the value of --base-config <field>=<value>', () => {
  /** The runs that the option keeps on its side: how many, and the latest one. */
  async function chosen(flag: '--base-config' | '--head-config', selector: string) {
    const valuesDir = join(dir, 'values');
    const run = await cli(
      'compare',
      flag === '--base-config' ? valuesDir : join(dir, 'value-reference'),
      flag === '--head-config' ? valuesDir : join(dir, 'value-reference'),
      '--by=',
      flag,
      selector,
      '--format=json',
    );
    if (run.code !== 0) return { code: run.code, stderr: run.stderr };
    const [found] = JSON.parse(run.stdout).evals;
    const side = flag === '--base-config' ? found.base : found.head;
    return { code: 0, runId: side.runId, runs: side.runs };
  }

  // A value that is JSON is that JSON value, and any other text is a string. So `x=1` is the
  // number, `x="1"` is the string, and a string that looks like JSON needs its quotes.
  it.each([
    ['x=null', 'null'],
    ['x="null"', 'nullText'],
    ['x=1', 'number'],
    ['x="1"', 'numberText'],
    ['x=true', 'true'],
    ['x="true"', 'trueText'],
    ['x=["###"]', 'list'],
    ['x="[\\"###\\"]"', 'listText'],
    ['x={"b":2,"a":1}', 'object'],
    ['x=low', 'low'],
    ['x="low"', 'low'],
    ['x="\\"low\\""', 'quoted'],
    ['x=b=c', 'equals'],
    ['x=', 'empty'],
    ['x=""', 'empty'],
  ])('chooses the one run whose field is the value of %s', async (selector, name) => {
    for (const flag of ['--base-config', '--head-config'] as const) {
      expect(await chosen(flag, selector)).toEqual({ code: 0, runId: valueId(name), runs: 1 });
    }
  });

  it.each([['x=2'], ['x=NULL'], ['x=[]'], ['x="low "'], ['x=false'], ['x="b=c"x']])(
    'chooses no run for %s',
    async (selector) => {
      const run = await chosen('--base-config', selector);
      expect(run).toMatchObject({ code: 1 });
      expect(run.stderr).toContain(`matches --base-config ${selector};`);
    },
  );

  // A long text has no room in the output, so the output shows its short hash, and the option
  // takes that text for it. A string with the text of that short hash needs its quotes.
  it('chooses a long text by the short hash that a report shows, and the string that looks like it by its quotes', async () => {
    const short = shortHashOf(LONG);
    expect(await chosen('--base-config', `x=${short}`)).toEqual({
      code: 0,
      runId: valueId('long'),
      runs: 1,
    });
    expect(await chosen('--base-config', `x="${short}"`)).toEqual({
      code: 0,
      runId: valueId('look'),
      runs: 1,
    });
  });
});

// `loadPrompt` of @trialkit/report-mlflow gives `{ template, version, uri }`, and the app puts it in
// `config.prompt`. The reports then name and choose runs by the prompt version, a number.
describe('trialkit: the config that loadPrompt gives', () => {
  const promptDir = () => join(dir, 'prompts');
  const config = (version: number) => ({
    prompt: {
      template: `Classify the ticket, version ${version}.`,
      version,
      uri: `prompts:/triage/${version}`,
    },
  });
  const runs: Record<number, string> = {};

  beforeAll(async () => {
    await withClock(async () => {
      for (const [hour, version] of [
        [10, 1],
        [11, 2],
        [12, 2],
      ] as const) {
        runs[hour] = await record(promptDir(), {
          time: `2026-10-05T${hour}:00:00.000Z`,
          labels: {},
          evalName: 'triage',
          script: {
            a: ['pass', 'pass', 'pass'],
            b: ['pass', 'pass', version === 1 ? 'pass' : 'fail'],
          },
          config: config(version),
        });
      }
    });
  }, FIXTURE_LIMIT_MS);

  it('makes a series for each prompt version', async () => {
    const { code, stdout } = await cli(
      'report',
      promptDir(),
      '--by',
      'config.prompt.version',
      '--format=json',
    );
    expect(code).toBe(0);
    const [triage] = JSON.parse(stdout).evals;
    expect(
      triage.series.map((s: { name: string; runs: unknown[] }) => [s.name, s.runs.length]),
    ).toEqual([
      ['1', 1],
      ['2', 2],
    ]);
  });

  it('compares the latest run of version 2 with the run of version 1, chosen by the version as a number', async () => {
    const { code, stdout } = await cli(
      'compare',
      promptDir(),
      promptDir(),
      '--by=',
      '--base-config',
      'prompt.version=1',
      '--head-config',
      'prompt.version=2',
      '--format=json',
    );
    expect(code).toBe(0);
    const [triage] = JSON.parse(stdout).evals;
    expect([triage.base.runId, triage.head.runId]).toEqual([runs[10], runs[12]]);
    expect([triage.base.runs, triage.head.runs]).toEqual([1, 2]);
  });
});
