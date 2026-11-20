// The committed manifests of RAGTruth, HAGRID, AttributionBench, SummEval and FRANK, read offline:
// which sets are committed, how many cases each recipe has, what each set read and dropped, and what
// a manifest must not hold.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NEWS_RUBRIC } from '../../real/summeval.ts';

const real = (path: string) => fileURLToPath(new URL(`../../real/${path}`, import.meta.url));

interface Manifest {
  sample: 'committed' | 'manifest-only';
  fixtures: {
    recipe: string;
    rubricSha256: string;
    rules: Record<string, unknown>;
    cases: { id: string; split: string; group: string; label: boolean }[];
  }[];
}

const NAMES = ['ragtruth', 'hagrid', 'attributionbench', 'frank', 'summeval-news'];

const read = async (name: string) =>
  JSON.parse(await readFile(real(`manifests/${name}.json`), 'utf8')) as Manifest;

/** The cases of a recipe by split and label, as "development true" and so on. */
function counts(manifest: Manifest, recipe: string) {
  const result: Record<string, number> = {};
  for (const { split, label } of manifest.fixtures.find((one) => one.recipe === recipe)?.cases ??
    []) {
    result[`${split} ${label}`] = (result[`${split} ${label}`] ?? 0) + 1;
  }
  return result;
}

const balanced = (development: number, holdout: number) => ({
  'development true': development,
  'development false': development,
  'holdout true': holdout,
  'holdout false': holdout,
});

const rulesOf = async (name: string) => (await read(name)).fixtures[0]?.rules;

describe('the committed manifests of the first sets', () => {
  it('commits the HAGRID sample and no other: the other sets keep no text in the repository', async () => {
    expect((await read('hagrid')).sample).toBe('committed');
    expect(existsSync(real('samples/hagrid/NOTICE'))).toBe(true);
    for (const name of ['ragtruth', 'frank', 'summeval-news', 'attributionbench']) {
      expect((await read(name)).sample).toBe('manifest-only');
      expect(existsSync(real(`samples/${name}`))).toBe(false);
    }
  });

  it('has no manifest of a fixture that was removed: the sensitivity run and the shipped rubric', () => {
    expect(existsSync(real('manifests/ragtruth-no-implicit.json'))).toBe(false);
    expect(existsSync(real('manifests/summeval.json'))).toBe(false);
  });

  it('has the cases that the plan asks for, in each recipe, split and label', async () => {
    expect(counts(await read('ragtruth'), 'faithfulness')).toEqual(balanced(30, 150));
    expect(counts(await read('ragtruth'), 'context-alignment')).toEqual(balanced(20, 100));
    expect(counts(await read('hagrid'), 'citation-grounding')).toEqual(balanced(15, 75));
    expect(counts(await read('attributionbench'), 'citation-grounding')).toEqual(balanced(15, 75));
    expect(counts(await read('frank'), 'faithfulness')).toEqual(balanced(10, 50));
    expect(counts(await read('summeval-news'), 'summary-quality')).toEqual(balanced(20, 100));
  });

  it('keeps the groups of a manifest in one split each', async () => {
    for (const name of NAMES) {
      for (const { recipe, cases } of (await read(name)).fixtures) {
        const splits = new Map<string, Set<string>>();
        for (const { group, split } of cases) {
          splits.set(group, (splits.get(group) ?? new Set()).add(split));
        }
        expect(
          [...splits.values()].filter((set) => set.size > 1),
          `${name} ${recipe}`,
        ).toEqual([]);
      }
    }
  });

  it('takes one answer at most from a source for faithfulness, and two cases for alignment', async () => {
    const ragtruth = await read('ragtruth');
    const per = (recipe: string) => {
      const groups = new Map<string, number>();
      for (const { group } of ragtruth.fixtures.find((one) => one.recipe === recipe)?.cases ?? []) {
        groups.set(group, (groups.get(group) ?? 0) + 1);
      }
      return Math.max(...groups.values());
    };
    expect(per('faithfulness')).toBe(1);
    expect(per('context-alignment')).toBeLessThanOrEqual(2);
  });

  it('marks the implicit_true failures in the main RAGTruth run instead of making a second fixture', async () => {
    const rules = (await read('ragtruth')).fixtures.find(
      (one) => one.recipe === 'faithfulness',
    )?.rules;
    expect(rules?.['implicitOnly']).toEqual(expect.stringContaining('metadata.implicitOnly'));
  });

  it('records the hash of the news rubric of SummEval', async () => {
    const news = (await read('summeval-news')).fixtures[0];
    expect(news?.rubricSha256).toBe(createHash('sha256').update(NEWS_RUBRIC).digest('hex'));
  });

  it('joins every SummEval summary to its article exactly: nothing is dropped for a missing match', async () => {
    expect((await rulesOf('summeval-news'))?.['counts']).toEqual({
      summaries: 1600,
      excluded: 16,
      noArticle: 0,
      notInCopy: 0,
      ambiguous: 454,
      tooLong: 0,
      kept: 1130,
    });
  });

  it('lists the SummEval article that a provider refused, and keeps it out of every split', async () => {
    const article = 'dm-test-2c6695b438980783754f7db28129ec2fbb3e6e21';
    const news = await read('summeval-news');
    expect(news.fixtures[0]?.rules['excluded']).toEqual([
      { article, reason: 'refused by provider moderation on Anthropic, 2026-11-19' },
    ]);
    expect(news.fixtures[0]?.cases.filter((one) => one.group === article)).toEqual([]);
    expect(counts(news, 'summary-quality')).toEqual(balanced(20, 100));
  });

  it('says what each set read and dropped, so that the numbers can be read against it', async () => {
    expect((await rulesOf('hagrid'))?.['dropped']).toEqual({
      development: {
        unlabeled: 2460,
        outOfRange: 0,
        unsupported: 18,
        uncitedChunk: 21,
        lateMarker: 55,
        truncated: 15,
        tooLong: 0,
      },
      holdout: {
        unlabeled: 161,
        outOfRange: 1,
        unsupported: 31,
        uncitedChunk: 41,
        lateMarker: 67,
        truncated: 26,
        tooLong: 0,
      },
    });
    expect((await rulesOf('attributionbench'))?.['counts']).toEqual({
      items: 4494,
      severalReferences: 646,
      leftOut: { ExpertQA: 1003, HAGRID: 799, BEGIN: 436 },
      unsupported: 0,
      tooLong: 10,
      kept: 1600,
    });
    expect((await rulesOf('frank'))?.['counts']).toEqual({
      summaries: 2246,
      excluded: 5,
      unk: 161,
      ambiguous: 159,
      tooLong: 0,
      kept: 1921,
    });
  });

  it('lists the FRANK article that a provider refused, and keeps it out of every split', async () => {
    const article = '1d448f2090c737fbe32242eb26b57acf3ba8c08b';
    const frank = await read('frank');
    expect(frank.fixtures[0]?.rules['excluded']).toEqual([
      { article, reason: 'refused by provider moderation on Anthropic, 2026-11-19' },
    ]);
    const cases = frank.fixtures.flatMap((one) => one.cases);
    expect(cases.filter((one) => one.group === article)).toEqual([]);
    expect(counts(frank, 'faithfulness')).toEqual(balanced(10, 50));
  });

  it('flags the HAGRID answers that repeat a sentence: 16 of the 90 failures and 1 of the 90 passes', async () => {
    const text = await readFile(real('samples/hagrid/citation-grounding.v1.json'), 'utf8');
    const { cases } = JSON.parse(text) as {
      cases: { label: boolean; evalCase: { metadata: { repeatsSentence: boolean } } }[];
    };
    const flagged = (label: boolean) =>
      cases.filter((one) => one.label === label && one.evalCase.metadata.repeatsSentence).length;
    expect([flagged(false), flagged(true)]).toEqual([16, 1]);
    expect(cases.filter((one) => !one.label)).toHaveLength(90);
    expect(cases.filter((one) => one.label)).toHaveLength(90);
  });

  it('names no path of a machine in a manifest or in the sample', async () => {
    const files = [
      ...NAMES.map((name) => `manifests/${name}.json`),
      'samples/hagrid/citation-grounding.v1.json',
      'samples/hagrid/NOTICE',
    ];
    for (const file of files) {
      const text = await readFile(real(file), 'utf8');
      expect(text, file).not.toMatch(/(?<![A-Za-z])[A-Za-z]:[\\/]|\/Users\/|\/home\//);
    }
  });
});
