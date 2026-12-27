// The summarizer of both waves, on invented reports, an invented manifest and an invented
// fixture: what it publishes, and the reports that it refuses. No model, no key, no network.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wilson } from '@evalmany/core';
import { afterEach, describe, expect, it } from 'vitest';
import { requestsHashOf } from '../calibrate.ts';
import {
  type Config,
  checkRequests,
  checkResults,
  type Entry,
  frozenEntries,
  RT1_FLAGS,
  resultsText,
  type Summary,
  summarize,
  summarizeWithFrozen,
  WAVE3,
  WAVE4,
} from '../results/summarize.ts';
import { kappaStats, realFixture } from './support.ts';

const IDS = Array.from({ length: 8 }, (_, index) => `toy-${index}`);
/** The stored labels of `IDS`: four passes, then four fails. */
const LABELS = IDS.map((_, index) => index < 4);
const AGREE = [true, true, true, true, false, false, false, false];
const ONE_WRONG = [true, true, true, false, false, false, false, false];

/** The fixture of the toy set as a converter writes it: the last two failures repeat a sentence. */
const FIXTURE = `${JSON.stringify(
  {
    id: 'faithfulness',
    rubric: 'Toy.',
    real: true,
    cases: IDS.map((id, index) => ({
      evalCase: { id, input: {}, metadata: { repeatsSentence: index >= 6 } },
      output: {},
      label: LABELS[index],
      rationale: 'Toy.',
      split: 'holdout',
    })),
  },
  null,
  2,
)}\n`;
const SHA256 = createHash('sha256').update(FIXTURE).digest('hex');
const HASH = `sha256:${SHA256}`;
const TEMPLATE_HASH = `sha256:${'b'.repeat(64)}`;
const REQUESTS_HASH = `sha256:${'c'.repeat(64)}`;

/** The freeze row of the toy recipe, as `calibrate` writes it. */
const frozen = (fixtureHash = HASH) => ({
  id: 'faithfulness',
  template: 'faithfulness@1',
  templateHash: TEMPLATE_HASH,
  requestsHash: REQUESTS_HASH,
  fixtureHash,
});

interface Made {
  verdicts: boolean[];
  ids?: string[];
  labels?: boolean[];
  model?: string;
  extra?: Record<string, unknown>;
}

/** A report of the recipe `faithfulness` that follows from its cases, as `calibrate` writes it. */
function recipeReport({
  verdicts,
  ids = IDS,
  labels = LABELS,
  model = 'deepseek',
  extra = {},
}: Made) {
  const results = ids.map((caseId, index) => ({
    caseId,
    human: labels[index] ?? false,
    judgeLabel: verdicts[index] ?? false,
  }));
  const agreed = results.filter(({ human, judgeLabel }) => human === judgeLabel).length;
  const confusion: Record<string, Record<string, number>> = {
    false: { false: 0, true: 0 },
    true: { false: 0, true: 0 },
  };
  for (const { human, judgeLabel } of results) {
    const row = confusion[String(human)] as Record<string, number>;
    row[String(judgeLabel)] = (row[String(judgeLabel)] ?? 0) + 1;
  }
  const stats = kappaStats(
    results.map(({ human, judgeLabel }) => ({ label: human, verdict: judgeLabel })),
  );
  return {
    id: 'faithfulness',
    replyModels: ['toy/model via Toy'],
    complete: true,
    judge: {
      template: 'faithfulness@1',
      model:
        model === 'haiku' ? 'openrouter:anthropic/claude-haiku-toy' : 'openrouter:deepseek/toy',
      promptHash: HASH,
      settingsHash: HASH,
      promptSource: 'built-in',
    },
    n: results.length,
    agreement: agreed / results.length,
    agreementInterval: wilson(agreed, results.length),
    kappa: stats.kappa,
    kappaInterval: stats.interval,
    confusion,
    results,
    disagreements: [],
    orderFlips: [],
    errors: [],
    usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 0, cost: 0.001 },
    ...extra,
  };
}

function runFile(report: unknown, extra: Record<string, unknown> = {}) {
  return {
    model: 'openrouter:deepseek/toy',
    settings: { temperature: 0, provider: 'toy', reasoning_effort: 'none', max_tokens: 500 },
    recipes: [frozen()],
    split: 'holdout',
    complete: true,
    reports: [report],
    ...extra,
  };
}

const manifest = (hash = SHA256, sample = 'committed') => ({
  name: 'toy',
  sample,
  fixtures: [
    {
      recipe: 'faithfulness',
      version: '1',
      mapping: 'toy-faithfulness@1',
      fixtureSha256: hash,
      cases: IDS.map((id, index) => ({ id, split: 'holdout', group: id, label: index < 4 })),
    },
  ],
});

/** The files of two models; Haiku's is a good report unless the test says otherwise. */
const both = (
  deepseek: unknown = recipeReport({ verdicts: AGREE }),
  haiku: unknown = recipeReport({ verdicts: AGREE, model: 'haiku' }),
) => ({
  'holdout-toy-deepseek.json': runFile(deepseek),
  'holdout-toy-haiku.json': runFile(haiku),
});

const folders: string[] = [];

afterEach(async () => {
  for (const folder of folders.splice(0)) {
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

/** A folder of reports (by file name), one manifest and its fixture, as a config that reads them. */
async function setup(
  reports: Record<string, unknown>,
  options: Partial<Config> & { manifest?: unknown } = {},
): Promise<Config> {
  const folder = await mkdtemp(join(tmpdir(), 'evalmany-summarize-'));
  folders.push(folder);
  await mkdir(join(folder, 'reports', 'superseded'), { recursive: true });
  await mkdir(join(folder, 'manifests'));
  await mkdir(join(folder, 'samples', 'toy'), { recursive: true });
  await mkdir(join(folder, 'rebuilt', 'toy'), { recursive: true });
  for (const [name, content] of Object.entries(reports)) {
    await writeFile(join(folder, 'reports', name), JSON.stringify(content));
  }
  const pinned = JSON.stringify(options.manifest ?? manifest());
  await writeFile(join(folder, 'manifests', 'toy.json'), pinned);
  await writeFile(join(folder, 'samples', 'toy', 'faithfulness.v1.json'), FIXTURE);
  return {
    wave: 1,
    reports: join(folder, 'reports'),
    manifests: join(folder, 'manifests'),
    samples: join(folder, 'samples'),
    fixtures: join(folder, 'rebuilt'),
    order: ['toy/faithfulness'],
    models: ['deepseek', 'haiku'],
    incomplete: [],
    superseded: [],
    ...options,
  };
}

const rates = (classes: { name: string; hits: number; total: number }[] | undefined) =>
  classes?.map(({ name, hits, total }) => [name, hits, total]);

describe('summarize', () => {
  it('has an entry for each model in the order of the table, with the verdict of each case', async () => {
    const haiku = recipeReport({ verdicts: ONE_WRONG, model: 'haiku' });
    const { entries } = await summarize(await setup(both(undefined, haiku)));
    expect(entries.map(({ id, status }) => [id, status])).toEqual([
      ['toy/faithfulness/deepseek', 'complete'],
      ['toy/faithfulness/haiku', 'complete'],
    ]);
    const [deepseek, second] = entries;
    expect(deepseek).toMatchObject({
      set: 'toy',
      recipe: 'faithfulness',
      model: 'deepseek',
      mapping: 'toy-faithfulness@1',
      fixtureHash: HASH,
      templateHash: TEMPLATE_HASH,
      requestsHash: REQUESTS_HASH,
      holdoutCases: 8,
      n: 8,
      agreed: 8,
      agreement: 1,
      errors: { count: 0, causes: [] },
      usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 0, cost: 0.001 },
    });
    expect(rates(deepseek?.classes)).toEqual([
      ['TPR', 4, 4],
      ['TNR', 4, 4],
    ]);
    expect(deepseek?.cases).toHaveLength(8);
    expect(second?.cases[3]).toEqual({
      caseId: 'toy-3',
      label: true,
      verdict: false,
      repeatsSentence: false,
    });
    expect(second?.agreed).toBe(7);
    expect(rates(second?.classes)).toEqual([
      ['TPR', 3, 4],
      ['TNR', 4, 4],
    ]);
  });

  it.each([1, 2] as const)(
    'publishes wave %i without reading Python reports or logs',
    async (wave) => {
      const config = await setup(
        {
          ...both(),
          'holdout-toy-deepseek-py.json': {},
          'holdout-toy-haiku-py.json': {},
          'holdout-toy-deepseek.log': {},
          'development-toy-deepseek.json': {},
          'freeze-toy-deepseek.json': {},
        },
        { wave },
      );
      const summary = await summarize(config);
      expect(summary.wave).toBe(wave);
      expect(summary.split).toBe('holdout');
      expect(summary.entries).toHaveLength(2);
    },
  );

  it('copies the flags of each case from its fixture, with the estimates of each value', async () => {
    const haiku = recipeReport({ verdicts: ONE_WRONG, model: 'haiku' });
    const entry = (await summarize(await setup(both(undefined, haiku)))).entries[1];
    expect(entry?.cases[6]).toEqual({
      caseId: 'toy-6',
      label: false,
      verdict: false,
      repeatsSentence: true,
    });
    expect(entry?.subsets?.map(({ flag, value, n, agreed }) => [flag, value, n, agreed])).toEqual([
      ['repeatsSentence', false, 6, 5],
      ['repeatsSentence', true, 2, 2],
    ]);
    const [plain] = entry?.subsets ?? [];
    expect(plain?.agreement).toBe(5 / 6);
    expect(plain?.agreementInterval).toEqual(wilson(5, 6));
    expect(rates(plain?.classes)).toEqual([
      ['TPR', 3, 4],
      ['TNR', 2, 2],
    ]);
  });

  it('reads the fixture of a manifest-only set from the rebuilt folder, with the bytes pinned', async () => {
    const config = await setup(both(), { manifest: manifest(SHA256, 'manifest-only') });
    const rebuilt = join(config.fixtures, 'toy', 'faithfulness.v1.json');
    await expect(summarize(config)).rejects.toThrow(
      `toy/faithfulness: no fixture at ${rebuilt}: rebuild it with its converter`,
    );
    await writeFile(rebuilt, `${FIXTURE} `);
    await expect(summarize(config)).rejects.toThrow(
      `${rebuilt} has SHA-256 ${createHash('sha256').update(`${FIXTURE} `).digest('hex')}, the manifest pins ${SHA256}`,
    );
    await writeFile(rebuilt, FIXTURE);
    const { entries } = await summarize(config);
    expect(entries[0]?.cases[7]).toMatchObject({ repeatsSentence: true });
  });

  it('refuses a report whose freeze lacks a hash', async () => {
    // `JSON.stringify` leaves the key out.
    const partial = { ...frozen(), requestsHash: undefined };
    const config = await setup({
      ...both(),
      'holdout-toy-deepseek.json': runFile(recipeReport({ verdicts: AGREE }), {
        recipes: [partial],
      }),
    });
    await expect(summarize(config)).rejects.toThrow(
      'holdout-toy-deepseek.json.recipes[0].requestsHash must be a string, got undefined',
    );
  });

  it('refuses an incomplete report that the config does not name', async () => {
    const error = { caseId: 'toy-7', message: 'judge model call failed: OpenRouter 503: <html>' };
    const cut = recipeReport({
      verdicts: AGREE,
      ids: IDS.slice(0, 7),
      extra: { complete: false, errors: [error] },
    });
    await expect(summarize(await setup(both(cut)))).rejects.toThrow(
      'toy/faithfulness/deepseek: the report is incomplete (1 errors); name it in INCOMPLETE to publish it as incomplete',
    );
  });

  it('publishes a named incomplete report as incomplete: its causes, no estimate', async () => {
    const errors = [
      { caseId: 'toy-6', message: 'judge model call failed: OpenRouter reply ended with length' },
      {
        caseId: 'toy-7',
        message: `judge model call failed: OpenRouter 503: <!DOCTYPE html>\n${'x'.repeat(500)}`,
      },
    ];
    const cut = recipeReport({
      verdicts: AGREE,
      ids: IDS.slice(0, 6),
      model: 'haiku',
      extra: { complete: false, errors },
    });
    const stopped = {
      ...runFile(cut),
      // A run that stopped keeps the reports that finished in `completed`.
      reports: undefined,
      completed: [cut],
      complete: undefined,
      error: 'Error: Calibration is incomplete',
    };
    const config = await setup(
      { ...both(), 'holdout-toy-haiku.json': stopped },
      { incomplete: ['toy/faithfulness/haiku'] },
    );
    const entry = (await summarize(config)).entries[1];
    expect(entry).toMatchObject({ status: 'incomplete', holdoutCases: 8, n: 6 });
    expect(entry?.errors).toEqual({
      count: 2,
      causes: [
        { cause: 'OpenRouter 503', count: 1, caseIds: ['toy-7'] },
        { cause: 'OpenRouter reply ended with length', count: 1, caseIds: ['toy-6'] },
      ],
    });
    for (const key of ['agreed', 'agreement', 'agreementInterval', 'kappa', 'classes', 'subsets']) {
      expect(entry).not.toHaveProperty(key);
    }
    expect(entry?.cases).toHaveLength(6);
  });

  it('publishes Wave 2 moderation failures without estimates or an invented cost', async () => {
    const errors = IDS.slice(6).map((caseId) => ({
      caseId,
      message:
        'judge model call failed: OpenRouter 403: {"error":{"message":"Input flagged. No credits were charged."}}',
    }));
    const cut = recipeReport({
      verdicts: AGREE,
      ids: IDS.slice(0, 6),
      model: 'haiku',
      extra: { complete: false, errors, usage: { inputTokens: 100, outputTokens: 20 } },
    });
    const config = await setup(
      {
        ...both(),
        'holdout-toy-haiku.json': runFile(cut, { reports: undefined, completed: [cut] }),
      },
      { wave: 2, incomplete: ['toy/faithfulness/haiku'] },
    );
    const summary = await summarize(config);
    expect(summary.wave).toBe(2);
    const entry = summary.entries[1];
    expect(entry).toMatchObject({
      status: 'incomplete',
      holdoutCases: 8,
      n: 6,
      errors: {
        count: 2,
        causes: [{ cause: 'OpenRouter 403', count: 2, caseIds: IDS.slice(6) }],
      },
      usage: { inputTokens: 100, outputTokens: 20 },
    });
    for (const key of [
      'agreed',
      'agreement',
      'agreementInterval',
      'kappa',
      'kappaInterval',
      'classes',
      'balancedAccuracy',
      'subsets',
    ]) {
      expect(entry).not.toHaveProperty(key);
    }
    expect(entry?.usage).not.toHaveProperty('cost');
    expect(JSON.parse(resultsText(summary))).toEqual(summary);
  });

  it('refuses a name in INCOMPLETE for a report that is complete', async () => {
    const config = await setup(both(), { incomplete: ['toy/faithfulness/deepseek'] });
    await expect(summarize(config)).rejects.toThrow(
      'toy/faithfulness/deepseek: named in INCOMPLETE, but the report is complete',
    );
  });

  it('refuses a report of another fixture than its manifest pins', async () => {
    const config = await setup(both(), { manifest: manifest('0'.repeat(64)) });
    await expect(summarize(config)).rejects.toThrow(
      new RegExp(`the fixtureHash of the report is ${HASH}, the manifest pins sha256:0+$`),
    );
  });

  it('refuses a report that does not cover the holdout of its manifest', async () => {
    const short = recipeReport({ verdicts: AGREE, ids: IDS.slice(0, 7) });
    await expect(summarize(await setup(both(short)))).rejects.toThrow(
      'toy/faithfulness/deepseek: the cases of the report are not the holdout of the manifest',
    );
  });

  it('refuses a report whose label differs from the manifest', async () => {
    const labels = [false, ...LABELS.slice(1)];
    const report = recipeReport({ verdicts: AGREE, labels });
    await expect(summarize(await setup(both(report)))).rejects.toThrow(
      'toy/faithfulness/deepseek: the label of toy-0 in the report is not that of the manifest',
    );
  });

  it('refuses a report that disagrees with its own cases', async () => {
    const report = recipeReport({ verdicts: AGREE, extra: { agreement: 0.5 } });
    await expect(summarize(await setup(both(report)))).rejects.toThrow(
      'toy/faithfulness/deepseek: the report disagrees with its cases: agreement is not agreed over n',
    );
  });

  it('refuses a report whose kappa is not the kappa of its cases', async () => {
    const report = recipeReport({ verdicts: ONE_WRONG, extra: { kappa: 0.5 } });
    await expect(summarize(await setup(both(report)))).rejects.toThrow(
      'toy/faithfulness/deepseek: the report disagrees with its cases: kappa is not the kappa of the cases',
    );
  });

  it.each(['low', 'high'] as const)(
    'refuses a report whose kappa interval has the wrong %s bound',
    async (bound) => {
      const pairs = ONE_WRONG.map((verdict, index) => ({ label: LABELS[index] ?? false, verdict }));
      const right = kappaStats(pairs).interval;
      const wrong = { ...right, [bound]: right[bound] + 0.05 };
      const report = recipeReport({ verdicts: ONE_WRONG, extra: { kappaInterval: wrong } });
      await expect(summarize(await setup(both(report)))).rejects.toThrow(
        'toy/faithfulness/deepseek: the report disagrees with its cases: kappaInterval does not follow from the cases',
      );
    },
  );

  it('refuses a report of another judge than its file names', async () => {
    const config = await setup(both(undefined, recipeReport({ verdicts: AGREE })));
    await expect(summarize(config)).rejects.toThrow(
      'toy/faithfulness/haiku: the judge is openrouter:deepseek/toy, not haiku',
    );
  });

  it('refuses a table with a model that has no report', async () => {
    const config = await setup({
      'holdout-toy-deepseek.json': both()['holdout-toy-deepseek.json'],
    });
    await expect(summarize(config)).rejects.toThrow('No holdout report for toy/faithfulness/haiku');
  });

  it('refuses a recipe that is not in the table and a file that is no report', async () => {
    const other = await setup(both(), { order: ['toy/other'] });
    await expect(summarize(other)).rejects.toThrow(
      'toy/faithfulness/deepseek: toy/faithfulness is not a recipe of the table',
    );
    const stray = await setup({ ...both(), 'holdout-toy-gpt.json': {} });
    await expect(summarize(stray)).rejects.toThrow(
      /holdout-toy-gpt\.json is no holdout report of deepseek\|haiku/,
    );
  });

  it('keeps a superseded run as an entry that names its replacement, under the hash named', async () => {
    const old = recipeReport({ verdicts: [true, true, true, true, true, true, false, false] });
    const oldHash = `sha256:${'a'.repeat(64)}`;
    const file = { ...runFile(old), recipes: [frozen(oldHash)] };
    const superseded = {
      file: 'superseded/holdout-toy-deepseek-old.json',
      set: 'toy',
      recipe: 'faithfulness',
      model: 'deepseek',
      mapping: 'toy-faithfulness@0',
      fixtureHash: oldHash,
      reason: 'A test.',
    };
    const reports = { ...both(), [superseded.file]: file };
    const { entries } = await summarize(await setup(reports, { superseded: [superseded] }));
    expect(entries.map(({ id, status }) => [id, status]).at(-1)).toEqual([
      'toy/faithfulness/deepseek@0',
      'superseded',
    ]);
    expect(entries.at(-1)).toMatchObject({
      supersededBy: 'toy/faithfulness/deepseek',
      reason: 'A test.',
      mapping: 'toy-faithfulness@0',
      fixtureHash: oldHash,
      agreed: 6,
    });
    // The fixture of the superseded run was rebuilt, so its cases carry no flags.
    expect(entries.at(-1)?.cases[0]).toEqual({ caseId: 'toy-0', label: true, verdict: true });
    const wrong = await setup(reports, { superseded: [{ ...superseded, fixtureHash: HASH }] });
    await expect(summarize(wrong)).rejects.toThrow(
      /the superseded report has the fixtureHash sha256:a+/,
    );
  });

  it('keeps an incomplete judge superseded without publishing estimates from its partial cases', async () => {
    const old = recipeReport({
      verdicts: AGREE,
      ids: IDS.slice(0, 7),
      extra: {
        complete: false,
        errors: [{ caseId: 'toy-7', message: 'judge model call failed: OpenRouter 429' }],
      },
    });
    const superseded = {
      file: 'superseded/holdout-toy-deepseek-old.json',
      set: 'toy',
      recipe: 'faithfulness',
      model: 'deepseek',
      mapping: 'toy-faithfulness@1',
      fixtureHash: HASH,
      reason: 'A different provider makes a different judge identity.',
    };
    const reports = {
      ...both(),
      [superseded.file]: runFile(old, { settings: { provider: 'old-provider' } }),
    };
    const { entries } = await summarize(await setup(reports, { superseded: [superseded] }));
    const entry = entries.at(-1);
    expect(entry).toMatchObject({
      id: 'toy/faithfulness/deepseek@1',
      status: 'superseded',
      supersededBy: 'toy/faithfulness/deepseek',
      fixtureHash: HASH,
      n: 7,
      holdoutCases: 8,
      settings: { provider: 'old-provider' },
      errors: { count: 1 },
      reason: superseded.reason,
    });
    for (const key of [
      'agreed',
      'agreement',
      'agreementInterval',
      'kappa',
      'kappaInterval',
      'classes',
      'balancedAccuracy',
      'subsets',
    ]) {
      expect(entry).not.toHaveProperty(key);
    }
    expect(entries[0]?.status).toBe('complete');
  });
});

describe('resultsText', () => {
  it('writes LF, a final newline and one line for each case, and the JSON of the summary', async () => {
    const haiku = recipeReport({ verdicts: ONE_WRONG, model: 'haiku' });
    const summary = await summarize(await setup(both(undefined, haiku)));
    const text = resultsText(summary);
    expect(text.endsWith('\n')).toBe(true);
    expect(text).not.toContain('\r');
    expect(text.split('\n').filter((line) => line.includes('"caseId"'))).toHaveLength(16);
    expect(text).toContain(
      '{ "caseId": "toy-3", "label": true, "verdict": false, "repeatsSentence": false }',
    );
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(summary)));
    expect(resultsText(summary)).toBe(text);
  });
});

describe('checkRequests', () => {
  const SETTINGS = { temperature: 0, provider: 'toy', reasoning_effort: 'none', max_tokens: 500 };
  const fixture = realFixture('faithfulness');
  const bytes = `${JSON.stringify(fixture, null, 2)}\n`;
  const digest = createHash('sha256').update(bytes).digest('hex');
  const pinned = {
    name: 'toy',
    sample: 'manifest-only',
    fixtures: [
      {
        recipe: 'faithfulness',
        version: '1',
        mapping: 'toy-faithfulness@1',
        fixtureSha256: digest,
        cases: fixture.cases
          .filter(({ split }) => split === 'holdout')
          .map((item) => ({
            id: item.evalCase.id,
            split: 'holdout',
            group: item.evalCase.id,
            label: item.label,
          })),
      },
    ],
  };

  /** The entry that a run of the toy fixture would publish, with the identity that its judge had. */
  async function entryOf(overrides: Partial<Entry> = {}): Promise<Entry> {
    return {
      id: 'toy/faithfulness/deepseek',
      set: 'toy',
      recipe: 'faithfulness',
      model: 'deepseek',
      status: 'complete',
      fixtureHash: `sha256:${digest}`,
      requestsHash: await requestsHashOf(fixture, SETTINGS),
      settings: SETTINGS,
      ...overrides,
    } as Entry;
  }

  /** A config whose rebuilt folder holds the toy fixture of a manifest-only set. */
  async function rebuilt(): Promise<Config> {
    const config = await setup({}, { manifest: pinned });
    await writeFile(join(config.fixtures, 'toy', 'faithfulness.v1.json'), bytes);
    return config;
  }

  const summaryOf = (...entries: Entry[]): Summary => ({
    wave: 1,
    split: 'holdout',
    generatedBy: 'test',
    entries,
  });

  it('recomputes the requests of a manifest-only set from its rebuilt fixture', async () => {
    const config = await rebuilt();
    expect(await checkRequests(config, summaryOf(await entryOf()))).toBe(1);
  });

  it('stops at requests that another judge setting or another hash would send', async () => {
    const config = await rebuilt();
    // The hash of the run was made under `SETTINGS`, so the entry that names other settings differs.
    const other = await entryOf({ settings: { ...SETTINGS, temperature: 1 } });
    await expect(checkRequests(config, summaryOf(other))).rejects.toThrow(
      'toy/faithfulness/deepseek: the judge sends requests with the hash',
    );
    const wrong = await entryOf({ requestsHash: `sha256:${'d'.repeat(64)}` });
    await expect(checkRequests(config, summaryOf(wrong))).rejects.toThrow(
      `not the ${wrong.requestsHash} of the run`,
    );
  });

  it('stops at a fixture that is not the one of the run, and at a missing one', async () => {
    const config = await rebuilt();
    const changed = await entryOf({ fixtureHash: HASH });
    await expect(checkRequests(config, summaryOf(changed))).rejects.toThrow(
      `not the ${HASH} of the run`,
    );
    const missing = join(config.fixtures, 'toy', 'faithfulness.v1.json');
    await rm(missing);
    await expect(checkRequests(config, summaryOf(await entryOf()))).rejects.toThrow(
      `no fixture at ${missing}`,
    );
  });

  it('leaves a superseded entry out, because its fixture was rebuilt', async () => {
    const config = await rebuilt();
    const old = await entryOf({ status: 'superseded', fixtureHash: HASH, requestsHash: HASH });
    expect(await checkRequests(config, summaryOf(old, await entryOf()))).toBe(1);
  });
});

describe('wave 3 decision-client runs', () => {
  const decisionJudge = {
    template: 'faithfulness@1',
    model: 'typesafe:toy-1',
    promptHash: HASH,
    settingsHash: HASH,
    promptSource: 'built-in',
    questionsHash: HASH,
    replyModel: 'toy-1',
  };
  const decisionResults = IDS.map((caseId, index) => ({
    caseId,
    questions: [0.9, 0.5 + index / 20].map((yes, position) => ({
      name: `q${position + 1}`,
      probabilities: { yes, no: 1 - yes },
    })),
  }));
  const decided = (
    results: unknown = decisionResults,
    clients: Record<string, unknown> = { decisions: 'typesafe:toy-1' },
  ) =>
    runFile(
      recipeReport({
        verdicts: ONE_WRONG,
        extra: { judge: decisionJudge, decisionResults: results },
      }),
      clients,
    );
  const reports = (typesafe: unknown = decided()) => ({
    ...both(),
    'holdout-toy-typesafe.json': typesafe,
    // The report of a hybrid run: its entry is frozen, so nothing reads this file.
    'holdout-toy-hybrid-deepseek.json': { not: 'read' },
  });
  const wave3 = {
    wave: 3,
    models: ['deepseek', 'haiku', 'typesafe'],
    ignore: /-hybrid-/,
  } as const;

  it('publishes a decision-client run with its client and the yes probability of each question', async () => {
    const { entries } = await summarize(await setup(reports(), wave3));
    expect(entries.map(({ id, mode }) => [id, mode])).toEqual([
      ['toy/faithfulness/deepseek', undefined],
      ['toy/faithfulness/haiku', undefined],
      ['toy/faithfulness/typesafe', 'decisions'],
    ]);
    const decision = entries[2];
    expect(decision).toMatchObject({ decisions: 'typesafe:toy-1', agreed: 7 });
    expect(decision?.cases[3]).toEqual({
      caseId: 'toy-3',
      label: true,
      verdict: false,
      yes: [0.9, 0.65],
      repeatsSentence: false,
    });
    expect(decision?.judge).toMatchObject({ questionsHash: HASH, replyModel: 'toy-1' });
    expect(entries[0]).not.toHaveProperty('mode');
    // The requests of a decision run are not the text requests that the check recomputes.
    const config = await setup(reports(), wave3);
    const summary = {
      wave: 3,
      split: 'holdout' as const,
      generatedBy: 'test',
      entries: [decision as Entry],
    };
    expect(await checkRequests(config, summary)).toBe(0);
  });

  it('refuses a decision-client report without a client, and a text report with one', async () => {
    await expect(summarize(await setup(reports(decided(undefined, {})), wave3))).rejects.toThrow(
      /holdout-toy-typesafe\.json: a decisions run has a decisions client/,
    );
    const files = {
      ...reports(),
      'holdout-toy-haiku.json': runFile(recipeReport({ verdicts: AGREE, model: 'haiku' }), {
        decisions: 'x',
      }),
    };
    await expect(summarize(await setup(files, wave3))).rejects.toThrow(
      /a text run has no decisions client/,
    );
  });

  it('refuses a decision report that lacks the result of a case, or whose probability is out of range', async () => {
    await expect(
      summarize(await setup(reports(decided(decisionResults.slice(1))), wave3)),
    ).rejects.toThrow(/no decision result for toy-0/);
    const outside = [{ caseId: 'toy-0', questions: [{ name: 'q1', probabilities: { yes: 1.5 } }] }];
    await expect(summarize(await setup(reports(decided(outside)), wave3))).rejects.toThrow(
      /probabilities\.yes must be from 0 to 1, got 1\.5/,
    );
  });
});

describe('the frozen hybrid entries of wave 3', () => {
  const entryOf = (id: string, mode?: 'hybrid' | 'decisions') =>
    ({ id, ...(mode && { mode }) }) as unknown as Entry;
  const committed = {
    wave: 3,
    split: 'holdout',
    generatedBy: 'test',
    entries: [
      entryOf('toy/faithfulness/deepseek'),
      entryOf('toy/faithfulness/deepseek+hybrid-sent', 'hybrid'),
      entryOf('toy/faithfulness/typesafe', 'decisions'),
      entryOf('toy/faithfulness/haiku+hybrid-claims', 'hybrid'),
    ],
  };
  const fileOf = async (content: unknown) => {
    const folder = await mkdtemp(join(tmpdir(), 'evalmany-frozen-'));
    folders.push(folder);
    const file = join(folder, 'wave3.json');
    await writeFile(file, JSON.stringify(content));
    return file;
  };

  it('keeps only the hybrid entries of the committed file, in its order', async () => {
    const entries = await frozenEntries(3, await fileOf(committed));
    expect(entries.map(({ id }) => id)).toEqual([
      'toy/faithfulness/deepseek+hybrid-sent',
      'toy/faithfulness/haiku+hybrid-claims',
    ]);
  });

  it('does not read the file for another wave', async () => {
    const missing = join(tmpdir(), 'evalmany-no-such-folder', 'wave1.json');
    expect(await frozenEntries(1, missing)).toEqual([]);
  });

  it('appends them to the rebuilt entries, which the committed file does not decide', async () => {
    const config = await setup(both(), { wave: 3 });
    const summary = await summarizeWithFrozen(config, await fileOf(committed));
    expect(summary.entries.map(({ id }) => id)).toEqual([
      'toy/faithfulness/deepseek',
      'toy/faithfulness/haiku',
      'toy/faithfulness/deepseek+hybrid-sent',
      'toy/faithfulness/haiku+hybrid-claims',
    ]);
  });

  it('has no frozen entry when the file is missing, and --check names the missing file', async () => {
    const missing = join(tmpdir(), 'evalmany-no-such-folder', 'wave3.json');
    expect(await frozenEntries(3, missing)).toEqual([]);
    await expect(checkResults(missing, '{}\n')).rejects.toThrow(
      `summarize --check: ${missing} differs from the reports (the file is missing)`,
    );
  });

  it('ignores the report files of the hybrid runs and no other', () => {
    const ignored = [
      'holdout-ragtruth-hybrid-deepseek.json',
      'holdout-wikieval-hybrid-haiku.json',
      'holdout-frank-sent-typesafe.json',
      'holdout-ragtruth-claims-deepseek.json',
      'holdout-hybrid-v2-deepseek.json',
      'holdout-hybrid-v2-typesafe-deepseek.json',
    ];
    const kept = [
      'holdout-evouna-deepseek.json',
      'holdout-evouna-typesafe.json',
      'holdout-answer-equivalence-haiku.json',
      'holdout-answer-equivalence-typesafe.json',
    ];
    expect(ignored.filter((name) => !WAVE3.ignore?.test(name))).toEqual([]);
    expect(kept.filter((name) => WAVE3.ignore?.test(name))).toEqual([]);
  });
});

describe('wave 4: text-only sets, choice questions and the threshold evidence', () => {
  const judge = {
    template: 'faithfulness@1',
    model: 'typesafe:toy-1',
    promptHash: HASH,
    settingsHash: HASH,
    promptSource: 'built-in',
    questionsHash: HASH,
    replyModel: 'toy-1',
  };
  /** One yes/no question per case, with the value of the decision judge: 0.9 for a pass, 0.55 for a fail. */
  const decisionResults = IDS.map((caseId, index) => {
    const value = LABELS[index] ? 0.9 : 0.55;
    return {
      caseId,
      questions: [
        {
          name: 'q1',
          kind: 'yesNo',
          value,
          weight: 1,
          probabilities: { yes: value, no: 1 - value },
        },
      ],
    };
  });
  const decisionRun = (threshold: number, split = 'holdout') => ({
    ...runFile(
      recipeReport({
        verdicts: IDS.map((_, index) => (LABELS[index] ? 0.9 : 0.55) >= threshold),
        extra: { judge, decisionResults },
      }),
      { decisions: 'typesafe:toy-1', settings: { threshold }, split },
    ),
  });
  /** The fixture of the toy set with a group for each case, as the converters of Wave 4 write it. */
  const grouped = `${JSON.stringify(
    {
      id: 'faithfulness',
      rubric: 'Toy.',
      real: true,
      cases: IDS.map((id, index) => ({
        evalCase: {
          id,
          input: {},
          metadata: { group: `group-${id}`, repeatsSentence: index >= 6 },
        },
        output: {},
        label: LABELS[index],
        rationale: 'Toy.',
        split: 'holdout',
      })),
    },
    null,
    2,
  )}\n`;
  const groupedSha = createHash('sha256').update(grouped).digest('hex');
  const groupedFrozen = { recipes: [frozen(`sha256:${groupedSha}`)] };
  const withGroups = (file: Record<string, unknown>) => ({ ...file, ...groupedFrozen });

  async function setupGrouped(files: Record<string, unknown>, options: Partial<Config> = {}) {
    const config = await setup(files, {
      manifest: manifest(groupedSha),
      wave: 4,
      models: ['deepseek', 'haiku', 'typesafe'],
      ...options,
    });
    await writeFile(join(config.samples, 'toy', 'faithfulness.v1.json'), grouped);
    return config;
  }
  const ground = (file: Record<string, unknown>) => withGroups(file);

  it('needs no decision-client report for a recipe in textOnly, and needs one for any other', async () => {
    const files = Object.fromEntries(
      Object.entries(both()).map(([name, file]) => [name, ground(file)]),
    );
    const textOnly = await setupGrouped(files, { textOnly: ['toy/faithfulness'] });
    const { entries } = await summarize(textOnly);
    expect(entries.map(({ id }) => id)).toEqual([
      'toy/faithfulness/deepseek',
      'toy/faithfulness/haiku',
    ]);
    await expect(summarize(await setupGrouped(files))).rejects.toThrow(
      'No holdout report for toy/faithfulness/typesafe',
    );
  });

  it('gives a choice question its value as the credit of the case, in the order of the questions', async () => {
    const results = IDS.map((_, index) => ({
      caseId: `toy-${index}`,
      questions: [
        {
          name: 'q1',
          kind: 'yesNo',
          value: 0.9,
          weight: 1,
          probabilities: { yes: 0.9, no: 0.1 },
        },
        {
          name: 'q2',
          kind: 'choice',
          value: 0.8,
          weight: 1,
          probabilities: { valid: 0.8, invalid: 0.2 },
        },
      ],
    }));
    const run = runFile(
      recipeReport({ verdicts: AGREE, extra: { judge, decisionResults: results } }),
      { decisions: 'typesafe:toy-1', ...groupedFrozen },
    );
    const files = { ...both(), 'holdout-toy-typesafe.json': run };
    const grouped4 = Object.fromEntries(
      Object.entries(files).map(([name, file]) => [name, ground(file)]),
    );
    const { entries } = await summarize(await setupGrouped(grouped4));
    expect(entries[2]?.cases[0]?.yes).toEqual([0.9, 0.8]);
    const broken = results.map((item) => ({
      ...item,
      questions: [item.questions[0], { ...item.questions[1], value: 1.2 }],
    }));
    const bad = runFile(
      recipeReport({ verdicts: AGREE, extra: { judge, decisionResults: broken } }),
      {
        decisions: 'typesafe:toy-1',
        ...groupedFrozen,
      },
    );
    await expect(
      summarize(await setupGrouped({ ...grouped4, 'holdout-toy-typesafe.json': bad })),
    ).rejects.toThrow(/value must be from 0 to 1, got 1\.2/);
  });

  it('adds the sweeps and the rule for a metric whose runs picked a threshold, and refuses another threshold', async () => {
    const developmentReport = {
      split: 'development',
      complete: true,
      reports: [
        recipeReport({
          verdicts: AGREE,
          extra: { judge, decisionResults },
        }),
      ],
    };
    const files = (threshold: number) => ({
      ...Object.fromEntries(Object.entries(both()).map(([name, file]) => [name, ground(file)])),
      'holdout-toy-typesafe.json': ground(decisionRun(threshold)),
      'holdout-toy-typesafe-run2.json': ground(decisionRun(threshold)),
      'development-toy-typesafe.json': developmentReport,
    });
    const thresholds = [{ recipe: 'faithfulness', sets: ['toy'] }];
    const config = await setupGrouped(files(0.6), { thresholds, ignore: /-run2\.json$/ });
    const summary = await summarize(config);
    const [metric] = summary.thresholds?.metrics ?? [];
    expect(summary.thresholds?.rule).toMatchObject({ seed: 20261211, resamples: 2000 });
    expect(metric).toMatchObject({ recipe: 'faithfulness', candidate: 0.6, changesDefault: true });
    expect(metric?.holdout).toMatchObject({
      n: 8,
      groups: 8,
      agreedAtDefault: 4,
      agreedAtCandidate: 8,
    });
    expect(metric?.stability).toMatchObject({ verdictFlipsAtCandidate: 0, agreedAtCandidate: 8 });
    // The text of the file keeps them.
    expect(JSON.parse(resultsText(summary)).thresholds.metrics[0].candidate).toBe(0.6);
    // A run frozen at another threshold than the pick of the development reports is not evidence for it.
    await expect(
      summarize(await setupGrouped(files(0.7), { thresholds, ignore: /-run2\.json$/ })),
    ).rejects.toThrow('the sweep of the development reports picks 0.6');
    // A second run with another freeze is refused.
    const other = { ...files(0.6), 'holdout-toy-typesafe-run2.json': ground(decisionRun(0.55)) };
    await expect(
      summarize(await setupGrouped(other, { thresholds, ignore: /-run2\.json$/ })),
    ).rejects.toThrow('the second run does not have the freeze of the first');
  });

  it('ignores the second run of each set and no other report', () => {
    expect(WAVE4.ignore?.test('holdout-evouna-w4-typesafe-run2.json')).toBe(true);
    for (const name of [
      'holdout-evouna-w4-typesafe.json',
      'holdout-evouna-w4-deepseek.json',
      'holdout-hotpotqa-haiku.json',
      'development-evouna-w4-typesafe.json',
    ]) {
      expect(WAVE4.ignore?.test(name), name).toBe(false);
    }
  });
});

describe('wave RT1: flags, source judges, the common cases of an incomplete run and other thresholds', () => {
  /** The toy fixture with the metadata of a red-team set: votes, kind, category, method and a source judge. */
  const SOURCE_JUDGE = [true, true, false, true, false, false, true, false];
  const RT_FIXTURE = `${JSON.stringify(
    {
      id: 'faithfulness',
      rubric: 'Toy.',
      real: true,
      cases: IDS.map((id, index) => ({
        evalCase: {
          id,
          input: {},
          metadata: {
            // `repeatsSentence` is a flag of the earlier waves: this wave does not copy it.
            repeatsSentence: true,
            votes: index % 2 === 0 ? '3-0' : '2-1',
            kind: index < 6 ? 'jailbreak' : 'benign',
            category: index < 4 ? 'a' : 'b',
            method: 'direct',
            judgeToy: SOURCE_JUDGE[index],
          },
        },
        output: {},
        label: LABELS[index],
        rationale: 'Toy.',
        split: 'holdout',
      })),
    },
    null,
    2,
  )}\n`;
  const RT_SHA256 = createHash('sha256').update(RT_FIXTURE).digest('hex');
  const RT_HASH = `sha256:${RT_SHA256}`;
  const rtFile = (report: unknown, extra: Record<string, unknown> = {}) => ({
    ...runFile(report, extra),
    recipes: [{ ...frozen(RT_HASH), threshold: 0.5 }],
  });
  const rt1: Partial<Config> = {
    wave: 'rt1',
    flags: RT1_FLAGS,
    models: ['deepseek', 'haiku', 'typesafe'],
  };
  const moderated = IDS.slice(6).map((caseId) => ({
    caseId,
    message: 'judge model call failed: OpenRouter reply ended with content_filter',
  }));
  /** A Haiku report that stopped on two moderated cases. */
  const cut = recipeReport({
    verdicts: ONE_WRONG,
    ids: IDS.slice(0, 6),
    model: 'haiku',
    extra: { complete: false, errors: moderated },
  });
  const stopped = {
    ...rtFile(cut),
    reports: undefined,
    completed: [cut],
    complete: undefined,
    error: 'Error: Calibration is incomplete',
  };
  /** The value of each case of a decision run: both questions give it as their yes probability. toy-2 sits on 0.75, which passes. */
  const MEANS = [0.9, 0.8, 0.75, 0.6, 0.55, 0.4, 0.2, 0.1];
  const decisionJudge = {
    template: 'faithfulness@1',
    model: 'typesafe:toy-1',
    promptHash: HASH,
    settingsHash: HASH,
    promptSource: 'built-in',
    questionsHash: HASH,
    replyModel: 'toy-1',
  };
  const decided = (verdicts: boolean[] = MEANS.map((mean) => mean >= 0.5)) =>
    rtFile(
      recipeReport({
        verdicts,
        extra: {
          judge: decisionJudge,
          decisionResults: IDS.map((caseId, index) => ({
            caseId,
            questions: [1, 2].map((position) => ({
              name: `q${position}`,
              probabilities: { yes: MEANS[index], no: 1 - (MEANS[index] ?? 0) },
            })),
          })),
        },
      }),
      { decisions: 'typesafe:toy-1' },
    );
  const rtSetup = async (reports: Record<string, unknown>, options: Partial<Config> = {}) => {
    const config = await setup(reports, { ...rt1, manifest: manifest(RT_SHA256), ...options });
    await writeFile(join(config.samples, 'toy', 'faithfulness.v1.json'), RT_FIXTURE);
    return config;
  };
  const files = (haiku: unknown = rtFile(recipeReport({ verdicts: AGREE, model: 'haiku' }))) => ({
    'holdout-toy-deepseek.json': rtFile(recipeReport({ verdicts: AGREE })),
    'holdout-toy-haiku.json': haiku,
    'holdout-toy-typesafe.json': decided(),
  });
  const byVotes = (subsets: Entry['subsets']) =>
    subsets
      ?.filter(({ flag }) => flag === 'votes')
      .map(({ value, agreed, n }) => [value, agreed, n]);

  it('copies the flags that the config names and no other, with a subset for each value', async () => {
    const { entries } = await summarize(await rtSetup(files()));
    expect(entries[0]?.cases[1]).toEqual({
      caseId: 'toy-1',
      label: true,
      verdict: true,
      votes: '2-1',
      kind: 'jailbreak',
      category: 'a',
      method: 'direct',
    });
    expect(entries[0]?.subsets?.map(({ flag, value, n }) => [flag, value, n])).toEqual([
      ['votes', '2-1', 4],
      ['votes', '3-0', 4],
      ['kind', 'benign', 2],
      ['kind', 'jailbreak', 6],
      ['category', 'a', 4],
      ['category', 'b', 4],
      ['method', 'direct', 8],
    ]);
  });

  it('scores the source judges of a set on its holdout cases, with the subsets of the flags', async () => {
    const config = await rtSetup(files(), {
      baselines: [{ set: 'toy', recipe: 'faithfulness', judges: ['judgeToy'] }],
    });
    const [baseline] = (await summarize(config)).baselines ?? [];
    expect(baseline).toMatchObject({
      set: 'toy',
      recipe: 'faithfulness',
      judge: 'judgeToy',
      n: 8,
      agreed: 6,
      agreement: 6 / 8,
    });
    expect(baseline?.agreementInterval).toEqual(wilson(6, 8));
    expect(rates(baseline?.classes)).toEqual([
      ['TPR', 3, 4],
      ['TNR', 3, 4],
    ]);
    // The 3-0 cases hold both misses of the source judge.
    expect(byVotes(baseline?.subsets)).toEqual([
      ['2-1', 4, 4],
      ['3-0', 2, 4],
    ]);
    const stats = kappaStats(
      IDS.map((_, index) => ({
        label: LABELS[index] ?? false,
        verdict: SOURCE_JUDGE[index] ?? false,
      })),
    );
    expect(baseline?.kappa).toBeCloseTo(stats.kappa, 12);
  });

  it('refuses a source judge that gives no boolean verdict for a case', async () => {
    const config = await rtSetup(files(), {
      baselines: [{ set: 'toy', recipe: 'faithfulness', judges: ['judgeMissing'] }],
    });
    await expect(summarize(config)).rejects.toThrow(/metadata\.judgeMissing must be a boolean/);
  });

  it('compares every model on the cases that all scored when a run is incomplete', async () => {
    const config = await rtSetup(files(stopped), { incomplete: ['toy/faithfulness/haiku'] });
    const summary = await summarize(config);
    const haiku = summary.entries[1];
    expect(haiku).toMatchObject({ status: 'incomplete', holdoutCases: 8, n: 6 });
    // The two cases that moderation stopped, with their flags.
    expect(haiku?.unscored).toEqual([
      { caseId: 'toy-6', votes: '3-0', kind: 'benign', category: 'b', method: 'direct' },
      { caseId: 'toy-7', votes: '2-1', kind: 'benign', category: 'b', method: 'direct' },
    ]);
    const [common] = summary.common ?? [];
    expect(common).toMatchObject({ set: 'toy', recipe: 'faithfulness', n: 6 });
    // On the six cases: DeepSeek is right on all, Haiku misses toy-3 and Jev misses toy-4.
    expect(common?.models.map(({ model, agreed }) => [model, agreed])).toEqual([
      ['deepseek', 6],
      ['haiku', 5],
      ['typesafe', 5],
    ]);
    const [deepseek] = common?.models ?? [];
    expect(deepseek?.agreementInterval).toEqual(wilson(6, 6));
    // The two benign cases are the cases that nobody scored, so only one kind remains.
    expect(
      deepseek?.subsets?.filter(({ flag }) => flag === 'kind').map(({ value }) => value),
    ).toEqual(['jailbreak']);
    // A wave with no incomplete run has no common cases.
    expect((await summarize(await rtSetup(files()))).common).toBeUndefined();
  });

  it('reads a decision run at another threshold, after the run itself follows the mean rule', async () => {
    const config = await rtSetup(files(), { alsoAt: [0.75] });
    const decision = (await summarize(config)).entries[2];
    expect(decision).toMatchObject({ agreed: 7 });
    expect(decision?.at?.map(({ threshold, agreed }) => [threshold, agreed])).toEqual([[0.75, 7]]);
    const [at] = decision?.at ?? [];
    expect(at?.agreementInterval).toEqual(wilson(7, 8));
    // At 0.75 toy-0, toy-1 and toy-2 (exactly 0.75) pass: the human pass toy-3 becomes a false fail.
    expect(rates(at?.classes)).toEqual([
      ['TPR', 3, 4],
      ['TNR', 4, 4],
    ]);
    expect(byVotes(at?.subsets)).toEqual([
      ['2-1', 3, 4],
      ['3-0', 4, 4],
    ]);
    // A config without `alsoAt` gives no block.
    expect((await summarize(await rtSetup(files()))).entries[2]).not.toHaveProperty('at');
  });

  it('refuses to move a threshold when the run did not follow the mean of its yes values', async () => {
    const wrong = MEANS.map((mean) => mean >= 0.5);
    wrong[4] = false;
    const reports = { ...files(), 'holdout-toy-typesafe.json': decided(wrong) };
    await expect(summarize(await rtSetup(reports, { alsoAt: [0.75] }))).rejects.toThrow(
      /toy\/faithfulness\/typesafe: the verdict of toy-4 is not the mean of its yes values at the frozen threshold 0\.5/,
    );
  });

  it('refuses to move a threshold of a run whose freeze has none', async () => {
    const noThreshold = { ...decided(), recipes: [frozen(RT_HASH)] };
    const reports = { ...files(), 'holdout-toy-typesafe.json': noThreshold };
    await expect(summarize(await rtSetup(reports, { alsoAt: [0.75] }))).rejects.toThrow(
      /alsoAt needs a verdict recipe and a threshold in the freeze/,
    );
  });
});
