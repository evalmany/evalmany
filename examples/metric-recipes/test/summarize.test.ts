// The summarizer of the Wave 1 reports, on invented reports and an invented manifest: what it
// publishes, and the reports that it refuses. No model, no key, no network.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wilson } from '@trialkit/core';
import { afterEach, describe, expect, it } from 'vitest';
import { type Config, resultsText, summarize } from '../results/summarize.ts';
import { kappaStats } from './support.ts';

const HASH = `sha256:${'f'.repeat(64)}`;
const IDS = Array.from({ length: 8 }, (_, index) => `toy-${index}`);
/** The stored labels of `IDS`: four passes, then four fails. */
const LABELS = IDS.map((_, index) => index < 4);
const AGREE = [true, true, true, true, false, false, false, false];
const ONE_WRONG = [true, true, true, false, false, false, false, false];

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
    recipes: [{ id: 'faithfulness', template: 'faithfulness@1', fixtureHash: HASH }],
    split: 'holdout',
    complete: true,
    reports: [report],
    ...extra,
  };
}

const manifest = (hash = HASH.slice('sha256:'.length)) => ({
  name: 'toy',
  fixtures: [
    {
      recipe: 'faithfulness',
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

/** A folder of reports (by file name) and one manifest, as a config that reads them. */
async function setup(
  reports: Record<string, unknown>,
  options: Partial<Config> & { manifest?: unknown } = {},
): Promise<Config> {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-summarize-'));
  folders.push(folder);
  await mkdir(join(folder, 'reports', 'superseded'), { recursive: true });
  await mkdir(join(folder, 'manifests'));
  for (const [name, content] of Object.entries(reports)) {
    await writeFile(join(folder, 'reports', name), JSON.stringify(content));
  }
  const pinned = JSON.stringify(options.manifest ?? manifest());
  await writeFile(join(folder, 'manifests', 'toy.json'), pinned);
  return {
    reports: join(folder, 'reports'),
    manifests: join(folder, 'manifests'),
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
    expect(second?.cases[3]).toEqual({ caseId: 'toy-3', label: true, verdict: false });
    expect(second?.agreed).toBe(7);
    expect(rates(second?.classes)).toEqual([
      ['TPR', 3, 4],
      ['TNR', 4, 4],
    ]);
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
    for (const key of ['agreed', 'agreement', 'agreementInterval', 'kappa', 'classes']) {
      expect(entry).not.toHaveProperty(key);
    }
    expect(entry?.cases).toHaveLength(6);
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
    const file = {
      ...runFile(old),
      recipes: [{ id: 'faithfulness', template: 'faithfulness@1', fixtureHash: oldHash }],
    };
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
      agreed: 6,
    });
    const wrong = await setup(reports, { superseded: [{ ...superseded, fixtureHash: HASH }] });
    await expect(summarize(wrong)).rejects.toThrow(
      /the superseded report has the fixtureHash sha256:a+/,
    );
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
    expect(text).toContain('{ "caseId": "toy-3", "label": true, "verdict": false }');
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(summary)));
    expect(resultsText(summary)).toBe(text);
  });
});
