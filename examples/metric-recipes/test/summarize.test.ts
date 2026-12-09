// The summarizer of both waves, on invented reports, an invented manifest and an invented
// fixture: what it publishes, and the reports that it refuses. No model, no key, no network.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wilson } from '@trialkit/core';
import { afterEach, describe, expect, it } from 'vitest';
import { requestsHashOf } from '../calibrate.ts';
import {
  type Config,
  checkRequests,
  type Entry,
  resultsText,
  type Summary,
  summarize,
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
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-summarize-'));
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

  describe('wave 3 runs that are not a plain text model', () => {
    const decisionJudge = {
      template: 'faithfulness@1',
      model: 'typesafe:toy-1',
      promptHash: HASH,
      settingsHash: HASH,
      promptSource: 'built-in',
      questionsHash: HASH,
      replyModel: 'toy-1',
    };
    const clients = {
      hybrid: {
        extractor: 'openrouter:deepseek/toy',
        decisions: 'text-decisions:openrouter:deepseek/toy',
      },
      decisions: { decisions: 'typesafe:toy-1' },
    };
    const wave3 = {
      wave: 3,
      models: ['deepseek', 'haiku', 'typesafe'],
      wanted: ['toy/faithfulness/typesafe', 'toy/faithfulness/deepseek+hybrid'],
    } as const;
    /** What a decision client scored, as `calibrate` keeps it: the questions of each case. */
    const decisionResults = IDS.map((caseId, index) => ({
      caseId,
      questions: [0.9, 0.5 + index / 20].map((yes, position) => ({
        name: `q${position + 1}`,
        probabilities: { yes, no: 1 - yes },
      })),
    }));
    /** A question of a decision result with any value as its yes probability. */
    const yesOf = (yes: unknown) => ({ name: 'q1', probabilities: { yes, no: 0 } });
    const decided = (results: unknown = decisionResults) =>
      runFile(
        recipeReport({
          verdicts: ONE_WRONG,
          extra: { judge: decisionJudge, decisionResults: results },
        }),
        clients.decisions,
      );
    const reports = (hybrid: Record<string, unknown> = clients.hybrid) => ({
      'holdout-toy-typesafe.json': decided(),
      'holdout-toy-hybrid-deepseek.json': runFile(recipeReport({ verdicts: AGREE }), hybrid),
    });

    it('publishes a decision-client run and a hybrid run as their own entries, with their clients', async () => {
      const config = await setup(reports(), wave3);
      const summary = await summarize(config);
      expect(summary.entries.map(({ id, mode }) => [id, mode])).toEqual([
        ['toy/faithfulness/typesafe', 'decisions'],
        ['toy/faithfulness/deepseek+hybrid', 'hybrid'],
      ]);
      const [decisions, hybrid] = summary.entries;
      expect(decisions).toMatchObject({ decisions: 'typesafe:toy-1', agreed: 7 });
      // The yes probability of each question, for the decision client alone, before the flags.
      expect(decisions?.cases[3]).toEqual({
        caseId: 'toy-3',
        label: true,
        verdict: false,
        yes: [0.9, 0.65],
        repeatsSentence: false,
      });
      expect(hybrid?.cases[0]).not.toHaveProperty('yes');
      expect(decisions).not.toHaveProperty('extractor');
      expect(decisions?.judge).toMatchObject({ questionsHash: HASH, replyModel: 'toy-1' });
      expect(hybrid).toMatchObject(clients.hybrid);
      // A text-model run has no mode: wave 1 and 2 files keep their bytes.
      expect((await summarize(await setup(both()))).entries[0]).not.toHaveProperty('mode');
      // The requests of these runs are not the text requests that the check recomputes.
      expect(await checkRequests(config, summary)).toBe(0);
    });

    it('refuses a hybrid or decision report whose clients are not those of its kind', async () => {
      await expect(summarize(await setup(reports({}), wave3))).rejects.toThrow(
        /a hybrid run has decisions and extractor, the report has neither/,
      );
      await expect(
        summarize(
          await setup(
            {
              ...reports(),
              'holdout-toy-typesafe.json': runFile(recipeReport({ verdicts: AGREE })),
            },
            wave3,
          ),
        ),
      ).rejects.toThrow(/a decisions run has decisions, the report has neither/);
    });

    it('refuses a version 1 hybrid report whose decision step is not the text step of its extractor', async () => {
      for (const decisions of ['typesafe:toy-1', 'text-decisions:openrouter:anthropic/toy']) {
        await expect(
          summarize(await setup(reports({ ...clients.hybrid, decisions }), wave3)),
        ).rejects.toThrow(
          /holdout-toy-hybrid-deepseek\.json: its decision step is .+, not the one of deepseek$/,
        );
      }
    });

    it('refuses a decision report that has no decision result for a case', async () => {
      const missing = decisionResults.slice(1);
      await expect(
        summarize(
          await setup({ ...reports(), 'holdout-toy-typesafe.json': decided(missing) }, wave3),
        ),
      ).rejects.toThrow(/toy\/faithfulness\/typesafe: no decision result for toy-0/);
    });

    it.each([
      [
        'a question without probabilities',
        { questions: [{ name: 'q1' }] },
        /questions\[0\]\.probabilities/,
      ],
      ['a yes probability above 1', { questions: [yesOf(1.5)] }, /must be from 0 to 1, got 1\.5/],
      [
        'a yes that is not a number',
        { questions: [yesOf('high')] },
        /\.yes must be a finite number/,
      ],
      ['no questions', { questions: [] }, /questions must not be empty/],
    ])('stops with a TypeError that names the case on %s', async (_what, broken, message) => {
      const results = decisionResults.map((result) =>
        result.caseId === 'toy-2' ? { ...result, ...broken } : result,
      );
      const summarized = summarize(
        await setup({ ...reports(), 'holdout-toy-typesafe.json': decided(results) }, wave3),
      );
      await expect(summarized).rejects.toThrow(TypeError);
      await expect(summarized).rejects.toThrow(/decisionResults of toy-2/);
      await expect(summarized).rejects.toThrow(message);
    });

    it('stops with a TypeError that names the case that has two decision results', async () => {
      const twice = [...decisionResults, decisionResults[5]];
      const summarized = summarize(
        await setup({ ...reports(), 'holdout-toy-typesafe.json': decided(twice) }, wave3),
      );
      await expect(summarized).rejects.toThrow(TypeError);
      await expect(summarized).rejects.toThrow(/has two results for toy-5/);
    });

    it('refuses an incomplete hybrid report that nothing names as incomplete', async () => {
      const stopped = recipeReport({
        verdicts: AGREE,
        extra: {
          complete: false,
          errors: [{ caseId: 'toy-0', message: 'hybrid extraction reply unreadable: items' }],
        },
      });
      const files = {
        ...reports(),
        'holdout-toy-hybrid-deepseek.json': runFile(stopped, clients.hybrid),
      };
      await expect(summarize(await setup(files, wave3))).rejects.toThrow(
        /toy\/faithfulness\/deepseek\+hybrid: the report is incomplete/,
      );
    });

    describe('a version 2 hybrid report that holds both folders', () => {
      const unassessedOf = (caseIds: string[], selected = 8) => ({
        count: caseIds.length,
        selected,
        interval: wilson(caseIds.length, selected),
        caseIds,
      });
      /** Faithfulness with two cases left unassessed, and answer relevance with all eight assessed. */
      const holdout = (
        faithfulness: Record<string, unknown> = {},
        relevance: Record<string, unknown> = {},
      ) => {
        const first = recipeReport({
          verdicts: AGREE.slice(0, 6),
          ids: IDS.slice(0, 6),
          labels: LABELS.slice(0, 6),
          extra: { unassessed: unassessedOf(['toy-6', 'toy-7']), ...faithfulness },
        });
        const second = recipeReport({
          verdicts: AGREE,
          extra: { id: 'answer-relevance', unassessed: unassessedOf([]), ...relevance },
        });
        return {
          'holdout-hybrid-v2-deepseek.json': runFile(first, {
            ...clients.hybrid,
            recipes: [frozen(), { ...frozen(), id: second.id }],
            reports: [first, second],
          }),
        };
      };
      const v2 = {
        wave: 3,
        models: ['deepseek'],
        order: ['ragtruth/faithfulness', 'wikieval/answer-relevance'],
        wanted: [
          'ragtruth/faithfulness/deepseek+hybrid-v2',
          'wikieval/answer-relevance/deepseek+hybrid-v2',
        ],
      } as const;
      /** The two sets of the hybrid folders, each with the toy manifest and sample of one recipe. */
      async function hybridFolders(files: Record<string, unknown>): Promise<Config> {
        const config = await setup(files, v2);
        const pinned = manifest();
        const [fixture] = pinned.fixtures;
        for (const [name, recipe] of [
          ['ragtruth', 'faithfulness'],
          ['wikieval', 'answer-relevance'],
        ] as const) {
          const body = { ...pinned, name, fixtures: [{ ...fixture, recipe }] };
          await writeFile(join(config.manifests, `${name}.json`), JSON.stringify(body));
          await mkdir(join(config.samples, name), { recursive: true });
          await writeFile(join(config.samples, name, `${recipe}.v1.json`), FIXTURE);
        }
        return config;
      }

      it('splits the entries by recipe, each with the fixture set of its folder and its unassessed cases', async () => {
        const { entries } = await summarize(await hybridFolders(holdout()));
        expect(entries.map(({ id, set, recipe, mode }) => [id, set, recipe, mode])).toEqual([
          ['ragtruth/faithfulness/deepseek+hybrid-v2', 'ragtruth', 'faithfulness', 'hybrid'],
          [
            'wikieval/answer-relevance/deepseek+hybrid-v2',
            'wikieval',
            'answer-relevance',
            'hybrid',
          ],
        ]);
        const [first, second] = entries;
        // The agreement covers the six assessed cases; the two unassessed cases are in no total.
        expect(first).toMatchObject({ holdoutCases: 8, n: 6, agreed: 6, agreement: 1 });
        expect(first?.unassessed).toEqual(unassessedOf(['toy-6', 'toy-7']));
        expect(first?.cases.map(({ caseId }) => caseId)).toEqual(IDS.slice(0, 6));
        expect(first?.errors.count).toBe(0);
        expect(second).toMatchObject({ holdoutCases: 8, n: 8, unassessed: unassessedOf([]) });
      });

      it('stops with a TypeError when the interval of the unassessed cases is not their Wilson interval', async () => {
        const wrong = {
          unassessed: { ...unassessedOf(['toy-6', 'toy-7']), interval: { low: 0, high: 1 } },
        };
        const summarized = summarize(await hybridFolders(holdout(wrong)));
        await expect(summarized).rejects.toThrow(TypeError);
        await expect(summarized).rejects.toThrow(/interval is not the Wilson interval of 2 of 8/);
      });

      it('refuses a report whose assessed and unassessed cases are not the holdout of the manifest', async () => {
        // Seven cases are accounted for, and one of the manifest is missing.
        const dropped = { unassessed: unassessedOf(['toy-6'], 7) };
        await expect(summarize(await hybridFolders(holdout(dropped)))).rejects.toThrow(
          /the cases of the report are not the holdout of the manifest/,
        );
      });

      it('refuses a report whose selected cases are not n + errors + count', async () => {
        const extra = { unassessed: unassessedOf(['toy-6', 'toy-7'], 9) };
        await expect(summarize(await hybridFolders(holdout(extra)))).rejects.toThrow(
          /ragtruth\/faithfulness\/deepseek\+hybrid-v2: the report disagrees with its cases: unassessed\.selected is 9, not n \+ errors \+ count = 8/,
        );
      });

      it('stops with a TypeError when the count of the unassessed cases is not their number', async () => {
        const counted = { unassessed: { ...unassessedOf(['toy-6', 'toy-7']), count: 3 } };
        const summarized = summarize(await hybridFolders(holdout(counted)));
        await expect(summarized).rejects.toThrow(TypeError);
        await expect(summarized).rejects.toThrow(/unassessed\.count is 3, with 2 case ids/);
      });

      it('refuses a recipe of a version 2 report that no fixture set is known for', async () => {
        const other = { id: 'summary-quality' };
        await expect(summarize(await hybridFolders(holdout({}, other)))).rejects.toThrow(
          /holdout-hybrid-v2-deepseek\.json: no fixture set is known for the recipe summary-quality/,
        );
      });

      it('refuses a version 2 report whose decision step is not the one its file name says', async () => {
        const [first] = Object.entries(holdout());
        const [name = '', file = {}] = first ?? [];
        const typesafeStep = { ...(file as object), decisions: 'typesafe:toy-1' };
        await expect(summarize(await hybridFolders({ [name]: typesafeStep }))).rejects.toThrow(
          /holdout-hybrid-v2-deepseek\.json: its decision step is typesafe:toy-1, not the one of deepseek$/,
        );
        const otherModel = {
          ...(file as object),
          decisions: 'text-decisions:openrouter:other/toy',
        };
        await expect(summarize(await hybridFolders({ [name]: otherModel }))).rejects.toThrow(
          /holdout-hybrid-v2-deepseek\.json: its decision step is text-decisions:openrouter:other\/toy/,
        );
        const textStep = {
          [name as string]: file,
          'holdout-hybrid-v2-typesafe-deepseek.json': file,
        };
        await expect(summarize(await hybridFolders(textStep))).rejects.toThrow(
          /holdout-hybrid-v2-typesafe-deepseek\.json: its decision step is text-decisions:openrouter:deepseek\/toy, not the one of deepseek \(TypeSafe\)/,
        );
      });
    });

    describe('a sentence hybrid report named for its set', () => {
      const none = { count: 0, selected: 8, interval: wilson(0, 8), caseIds: [] };
      const text = {
        extractor: 'openrouter:deepseek/toy',
        decisions: 'text-decisions:openrouter:deepseek/toy',
      };
      const jev = { extractor: 'openrouter:deepseek/toy', decisions: 'typesafe:toy-1' };
      /** The report of a run: a text step names its model, TypeSafe names its own client. */
      const sentence = (clientsOf: Record<string, string>, model: string) =>
        runFile(
          recipeReport({
            verdicts: AGREE,
            extra: {
              unassessed: none,
              judge: { ...decisionJudge, template: 'faithfulness-hybrid@1', model },
            },
          }),
          clientsOf,
        );
      const reportsOf = (second = jev) => ({
        'holdout-toy-sent-deepseek.json': sentence(text, text.decisions),
        'holdout-toy-sent-typesafe.json': sentence(second, second.decisions),
      });
      const sent = {
        wave: 3,
        models: ['deepseek', 'haiku', 'typesafe'],
        wanted: ['toy/faithfulness/deepseek+hybrid-sent', 'toy/faithfulness/typesafe+hybrid-sent'],
      } as const;

      it('publishes a run for each decision step as a hybrid entry of its set, with no unassessed case', async () => {
        const { entries } = await summarize(await setup(reportsOf(), sent));
        expect(entries.map(({ id, set, mode, decisions }) => [id, set, mode, decisions])).toEqual([
          ['toy/faithfulness/deepseek+hybrid-sent', 'toy', 'hybrid', text.decisions],
          ['toy/faithfulness/typesafe+hybrid-sent', 'toy', 'hybrid', 'typesafe:toy-1'],
        ]);
        for (const entry of entries) expect(entry.unassessed?.count).toBe(0);
        // The TypeSafe run has no yes probabilities of its own: only a decision-client run keeps them.
        expect(entries[1]?.cases[0]).not.toHaveProperty('yes');
      });

      it('refuses a report whose decision step is not the one its file name says', async () => {
        const text2 = { ...jev, decisions: text.decisions };
        await expect(summarize(await setup(reportsOf(text2), sent))).rejects.toThrow(
          /holdout-toy-sent-typesafe\.json: its decision step is text-decisions:openrouter:deepseek\/toy, not the one of typesafe/,
        );
        const haiku = { ...text, decisions: 'text-decisions:openrouter:anthropic/toy' };
        const files = {
          ...reportsOf(),
          'holdout-toy-sent-deepseek.json': sentence(haiku, haiku.decisions),
        };
        await expect(summarize(await setup(files, sent))).rejects.toThrow(
          /holdout-toy-sent-deepseek\.json: its decision step is text-decisions:openrouter:anthropic\/toy, not the one of deepseek/,
        );
      });
    });

    describe('a claims hybrid report named for its set', () => {
      const extractor = 'openrouter:deepseek/toy';
      const text = { extractor, decisions: `text-decisions:${extractor}` };
      const jevFallback = { extractor, decisions: 'typesafe:toy-1', fallback: extractor };
      const claim = (verdict: string, position: number) => ({
        name: `q${position + 1}`,
        probabilities: { yes: 0.5, no: 0.5 },
        verdict,
      });
      /** The cases toy-0 to toy-7: claims for six, none for toy-6, and a fallback record on toy-7. */
      const results = (verdicts: unknown[] = ['yes', 'no', 'idk']) =>
        IDS.map((caseId, index) => ({
          caseId,
          questions: index === 6 ? [] : verdicts.map((verdict, at) => claim(String(verdict), at)),
          ...(index === 7 ? { fallback: { model: 'toy' } } : {}),
        }));
      const claims = (clientsOf: Record<string, string>, scored: unknown = results()) =>
        runFile(
          recipeReport({
            verdicts: AGREE,
            extra: {
              decisionResults: scored,
              judge: { ...decisionJudge, template: 'faithfulness-hybrid@1', model: extractor },
            },
          }),
          clientsOf,
        );
      const reportsOf = (
        scored: unknown = results(),
        second: Record<string, string> = jevFallback,
      ) => ({
        'holdout-toy-claims-deepseek.json': claims(text, scored),
        'holdout-toy-claims-typesafe.json': claims(second, scored),
      });
      const claimed = {
        wave: 3,
        models: ['deepseek', 'haiku', 'typesafe'],
        wanted: [
          'toy/faithfulness/deepseek+hybrid-claims',
          'toy/faithfulness/typesafe+hybrid-claims',
        ],
      } as const;

      it('publishes the claim counts of each case, a case with no claim as zeros, and the fallback cases', async () => {
        const { entries } = await summarize(await setup(reportsOf(), claimed));
        expect(
          entries.map(({ id, mode, extractor: e, decisions, fallback }) => [
            id,
            mode,
            e,
            decisions,
            fallback,
          ]),
        ).toEqual([
          [
            'toy/faithfulness/deepseek+hybrid-claims',
            'hybrid',
            extractor,
            text.decisions,
            undefined,
          ],
          [
            'toy/faithfulness/typesafe+hybrid-claims',
            'hybrid',
            extractor,
            'typesafe:toy-1',
            extractor,
          ],
        ]);
        const [first, second] = entries;
        expect(first?.cases[0]?.claims).toEqual({ yes: 1, no: 1, idk: 1 });
        expect(first?.cases[6]?.claims).toEqual({ yes: 0, no: 0, idk: 0 });
        // A run with no fallback client does not state a count; one with it counts the decided cases.
        expect(first?.fallbackCases).toBeUndefined();
        expect(second?.fallbackCases).toBe(1);
        expect(
          second?.cases.filter(({ fallback }) => fallback).map(({ caseId }) => caseId),
        ).toEqual(['toy-7']);
        expect(first?.cases[0]).not.toHaveProperty('yes');
      });

      it('refuses a TypeSafe claims report without its fallback, or with another fallback than its extractor', async () => {
        const without = { extractor, decisions: 'typesafe:toy-1' };
        await expect(
          summarize(await setup(reportsOf(results(), without), claimed)),
        ).rejects.toThrow(
          /holdout-toy-claims-typesafe\.json: a hybrid run has decisions and extractor and fallback, the report has decisions and extractor/,
        );
        const other = { ...jevFallback, fallback: 'openrouter:other/toy' };
        await expect(summarize(await setup(reportsOf(results(), other), claimed))).rejects.toThrow(
          /holdout-toy-claims-typesafe\.json: its fallback is openrouter:other\/toy, not its extractor openrouter:deepseek\/toy/,
        );
      });

      it('refuses a text claims report that names a fallback, and a decision step that is not its own', async () => {
        const files = {
          ...reportsOf(),
          'holdout-toy-claims-deepseek.json': claims({ ...text, fallback: extractor }),
        };
        await expect(summarize(await setup(files, claimed))).rejects.toThrow(
          /holdout-toy-claims-deepseek\.json: a hybrid run has decisions and extractor, the report has decisions and extractor and fallback/,
        );
        const wrongStep = { extractor, decisions: 'typesafe:toy-1' };
        await expect(
          summarize(
            await setup(
              { ...reportsOf(), 'holdout-toy-claims-deepseek.json': claims(wrongStep) },
              claimed,
            ),
          ),
        ).rejects.toThrow(
          /holdout-toy-claims-deepseek\.json: its decision step is typesafe:toy-1, not the one of deepseek/,
        );
      });

      it('stops with a TypeError that names the case when a claim verdict is not yes, no or idk', async () => {
        const bad = results(['yes', 'maybe']);
        const summarized = summarize(await setup(reportsOf(bad), claimed));
        await expect(summarized).rejects.toThrow(TypeError);
        await expect(summarized).rejects.toThrow(
          /decisionResults\[0\]\.questions\[1\]\.verdict must be yes, no or idk/,
        );
      });

      it('refuses a case with no decision result, never counting it as zero claims', async () => {
        const dropped = results().filter(({ caseId }) => caseId !== 'toy-3');
        const summarized = summarize(await setup(reportsOf(dropped), claimed));
        await expect(summarized).rejects.toThrow(TypeError);
        await expect(summarized).rejects.toThrow(
          /toy\/faithfulness\/deepseek\+hybrid-claims: no decision result for toy-3/,
        );
        // A report with no decision results at all names its first case.
        await expect(summarize(await setup(reportsOf([]), claimed))).rejects.toThrow(
          /no decision result for toy-0/,
        );
      });

      it('refuses a case whose questions carry no claim verdict, and takes an empty list as zero claims', async () => {
        const verdictless = results().map((result, index) =>
          index === 2
            ? { ...result, questions: [{ name: 'q1', probabilities: { yes: 1, no: 0 } }] }
            : result,
        );
        await expect(summarize(await setup(reportsOf(verdictless), claimed))).rejects.toThrow(
          /no decision result for toy-2/,
        );
        const { entries } = await summarize(await setup(reportsOf(), claimed));
        expect(entries[0]?.cases[6]?.claims).toEqual({ yes: 0, no: 0, idk: 0 });
      });
    });
  });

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
