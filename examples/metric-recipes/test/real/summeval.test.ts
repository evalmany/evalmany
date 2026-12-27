import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { convert } from '../../real/shared/convert.ts';
import type { Converter } from '../../real/shared/converter.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import {
  casesOf,
  EXCLUDED,
  labelOf,
  NEWS_RUBRIC,
  rowsOf,
  SUMMEVAL,
  SUMMEVAL_ARTICLES,
  specOf,
} from '../../real/summeval.ts';
import { shippedRubric } from '../../real/support.ts';
import type { RecipeCase } from '../../recipes.ts';

// --- A synthetic annotation file and a synthetic copy of the articles --------------------------

/** The sums of the ratings of one summary, by a pattern that cycles: pass, fail, ambiguous. */
function sumsOf(article: number, system: number) {
  const v = (article * 5 + system * 11) % 10;
  if (v <= 3) return { consistency: 14 + (v % 2), relevance: 12 + (v % 3 === 0 ? 1 : 0) };
  if (v <= 6) return { consistency: 5 + v, relevance: 13 };
  if (v === 7) return { consistency: 15, relevance: 5 + (article % 4) };
  if (v === 8) return { consistency: 12, relevance: 10 };
  return { consistency: 7, relevance: 6 };
}

/** Three whole ratings from 1 to 5 that add up to `sum`. */
const ratingsOf = (sum: number) => {
  const base = Math.floor(sum / 3);
  const rest = sum - 3 * base;
  return [base + (rest > 0 ? 1 : 0), base + (rest > 1 ? 1 : 0), base];
};

const systems = Array.from({ length: 16 }, (_, system) => system);
const articleId = (article: number) => `${article % 2 === 0 ? 'cnn' : 'dm'}-test-${article}`;
const summaryOf = (article: number, system: number) => `Summary ${system} of article ${article}.`;

function annotationRow(article: number, system: number) {
  const { consistency, relevance } = sumsOf(article, system);
  const [c1, c2, c3] = ratingsOf(consistency);
  const [r1, r2, r3] = ratingsOf(relevance);
  const expert = (c: number | undefined, r: number | undefined) => ({
    coherence: 4,
    consistency: c,
    fluency: 5,
    relevance: r,
  });
  return {
    id: articleId(article),
    decoded: summaryOf(article, system),
    model_id: `M${system}`,
    expert_annotations: [expert(c1, r1), expert(c2, r2), expert(c3, r3)],
    turker_annotations: [],
  };
}

const lines = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n');

/** The annotation file: a row for each article and system, in the order of the systems. */
const annotations = (count = 100) =>
  lines(Array.from({ length: count }, (_, a) => systems.map((s) => annotationRow(a, s))).flat());

/**
 * The copy: the summaries of an article in a shuffled order, which differs for each article, and
 * rating columns that belong to the order of the original and not to the shuffled one, as in the
 * real copy. The converter must read neither.
 */
function copy(count = 100) {
  return Array.from({ length: count }, (_, a) => {
    const order = [...systems].sort((x, y) => ((x * 7 + a) % 16) - ((y * 7 + a) % 16));
    return {
      id: articleId(a),
      text: `Article ${a}.`,
      machine_summaries: order.map((s) => summaryOf(a, s)),
      consistency: systems.map(() => 5),
      relevance: systems.map(() => 1),
    };
  });
}

const parsed = () => rowsOf(annotations(), copy());
const specs = () => {
  const { rows, counts } = parsed();
  return specOf(rows, counts);
};

// --- Tests -------------------------------------------------------------------------------------

describe('labelOf', () => {
  const sums = (consistency: number, relevance: number) => ({
    consistency,
    relevance,
    coherence: 10,
    fluency: 15,
  });

  it('passes at 14/3 and 4: the sums 14 and 12 of 3 ratings', () => {
    expect(labelOf(sums(14, 12))).toBe('pass');
    expect(labelOf(sums(15, 15))).toBe('pass');
    expect(labelOf(sums(14, 11))).toBeUndefined();
    expect(labelOf(sums(13, 12))).toBeUndefined();
  });

  it('fails at 3 and 8/3: the sums 9 and 8', () => {
    expect(labelOf(sums(9, 15))).toBe('fail');
    expect(labelOf(sums(15, 8))).toBe('fail');
    expect(labelOf(sums(3, 3))).toBe('fail');
    expect(labelOf(sums(10, 15))).toBeUndefined();
    expect(labelOf(sums(15, 9))).toBeUndefined();
  });

  it('leaves out the middle band, and a failing rating beats a passing one', () => {
    expect(labelOf(sums(12, 10))).toBeUndefined();
    expect(labelOf(sums(9, 13))).toBe('fail');
    expect(labelOf(sums(15, 8))).toBe('fail');
  });
});

describe('rowsOf', () => {
  it('gives each summary its own system and ratings, whatever the order of the copy', () => {
    const { rows, counts } = parsed();
    expect(counts.summaries).toBe(1600);
    expect(counts.noArticle + counts.notInCopy).toBe(0);
    expect(counts.kept + counts.ambiguous + counts.tooLong).toBe(1600);
    for (const row of rows) {
      const [, system, article] = /^Summary (\d+) of article (\d+)\.$/.exec(row.summary) ?? [];
      const expected = sumsOf(Number(article), Number(system));
      // The text names the article and the system: the row holds their ratings, not another's.
      expect(row.articleId).toBe(articleId(Number(article)));
      expect(row.system).toBe(`M${system}`);
      expect(row.sums.consistency).toBe(expected.consistency);
      expect(row.sums.relevance).toBe(expected.relevance);
    }
  });

  it('keeps two summaries of an article that have the same text, each with its own ratings', () => {
    const first = annotationRow(0, 1);
    const second = { ...annotationRow(0, 2), decoded: first.decoded };
    expect(first.expert_annotations).not.toEqual(second.expert_annotations);
    const { rows } = rowsOf(lines([first, second]), [
      {
        id: first.id,
        text: 'Article 0.',
        machine_summaries: [first.decoded],
      },
    ]);
    expect(rows.map(({ system, sums }) => [system, sums.consistency])).toEqual([
      ['M1', sumsOf(0, 1).consistency],
      ['M2', sumsOf(0, 2).consistency],
    ]);
  });

  it('drops a summary whose article is not in the copy, or whose text the copy does not list', () => {
    const one = annotationRow(0, 0);
    const text = lines([
      one,
      annotationRow(1, 0),
      { ...annotationRow(0, 3), decoded: 'A summary that the copy does not list.' },
    ]);
    const { rows, counts } = rowsOf(text, [
      { id: one.id, text: 'Article 0.', machine_summaries: [one.decoded, summaryOf(0, 3)] },
    ]);
    expect(rows.map(({ system }) => system)).toEqual(['M0']);
    expect(counts).toMatchObject({ summaries: 3, noArticle: 1, notInCopy: 1, kept: 1 });
  });

  it('drops the middle band and a summary whose case is longer than the evidence limit', () => {
    expect(parsed().counts.ambiguous).toBeGreaterThan(0);
    const one = annotationRow(0, 0);
    const { rows, counts } = rowsOf(lines([one]), [
      { id: one.id, text: 'x'.repeat(33_000), machine_summaries: [one.decoded] },
    ]);
    expect(rows).toHaveLength(0);
    expect(counts.tooLong).toBe(1);
  });

  it('names the row of what it cannot read', () => {
    const one = annotationRow(0, 0);
    const table = [{ id: one.id, text: 'Article 0.', machine_summaries: [one.decoded] }];
    const where = 'model_annotations.aligned.jsonl row 1';
    const bad = (mutate: (row: ReturnType<typeof annotationRow>) => unknown) => () =>
      rowsOf(lines([mutate(structuredClone(one))]), table);
    expect(bad((row) => ({ ...row, expert_annotations: row.expert_annotations.slice(1) }))).toThrow(
      `${where}.expert_annotations must hold 3 experts, got 2`,
    );
    expect(
      bad((row) => ({
        ...row,
        expert_annotations: [
          { ...row.expert_annotations[0], consistency: 4.5 },
          ...row.expert_annotations.slice(1),
        ],
      })),
    ).toThrow(
      `${where}.expert_annotations[0].consistency must be a whole number from 1 to 5, got 4.5`,
    );
    expect(() => rowsOf(lines([one, one]), table)).toThrow(
      'row 2: the article cnn-test-0 has the system M0 twice',
    );
    expect(() => rowsOf('{oops}', table)).toThrow(
      'model_annotations.aligned.jsonl: line 1 is no JSON',
    );
    expect(() => rowsOf(lines([one]), [...table, ...table])).toThrow(
      'the article id "cnn-test-0" is used twice',
    );
  });
});

/** Which rating made a failing summary fail, from the means of the metadata. */
function failByOf(consistency: number, relevance: number, passes: boolean): string {
  if (passes) return 'none';
  const byConsistency = consistency <= 3;
  const byRelevance = relevance <= 8 / 3 + 1e-9;
  if (byConsistency && byRelevance) return 'both';
  return byConsistency ? 'consistency' : 'relevance';
}

describe('casesOf', () => {
  const { rows } = parsed();
  const cases = casesOf(rows);

  it('balances the labels: 20 and 100 of each', () => {
    for (const [split, count] of [
      ['development', 20],
      ['holdout', 100],
    ] as const) {
      for (const label of [true, false]) {
        expect(cases.filter((one) => one.split === split && one.label === label)).toHaveLength(
          count,
        );
      }
    }
  });

  it('takes at most two summaries of an article for each label', () => {
    const counts = new Map<string, number>();
    for (const one of cases) {
      const key = `${one.evalCase.metadata?.['group']}|${one.label}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    expect(Math.max(...counts.values())).toBe(2);
  });

  it('keeps all the summaries of an article in one split', () => {
    const splits = new Map<string, Set<string>>();
    for (const one of cases) {
      const group = String(one.evalCase.metadata?.['group']);
      splits.set(group, (splits.get(group) ?? new Set()).add(one.split));
    }
    expect([...splits.values()].every((set) => set.size === 1)).toBe(true);
  });

  it('gives the request, the article as the source text, the summary, the system and the ratings', () => {
    const pass = cases.find((one) => one.label);
    expect(pass?.evalCase.input).toEqual({
      request: 'Summarize this news article.',
      sourceText: expect.stringMatching(/^Article \d+\.$/),
    });
    expect(pass?.output.summary).toMatch(/^Summary \d+ of article \d+\.$/);
    expect(pass?.evalCase.id).toMatch(/^summeval-(cnn|dm)-test-\d+-M\d+$/);
    expect(pass?.evalCase.metadata).toMatchObject({
      dataset: 'summeval',
      revision: SUMMEVAL.revision,
      mapping: 'summeval-summary-quality@4',
      coherence: 4,
      fluency: 5,
    });
    expect(pass?.evalCase.metadata?.['system']).toMatch(/^M\d+$/);
    expect(pass?.rationale).toMatch(
      /^Expert means \(3 experts, scale 1 to 5\): consistency \d\.\d\d, relevance \d\.\d\d: consistency is at least 4\.67 and relevance is at least 4\.$/,
    );
    const fails = cases.filter((one) => !one.label).map((one) => one.rationale);
    expect(fails.some((text) => text.endsWith('consistency is at most 3.'))).toBe(true);
    expect(fails.some((text) => text.endsWith('relevance is at most 2.67.'))).toBe(true);
  });

  it('says which rating made a failing summary fail', () => {
    for (const one of cases) {
      const { consistency, relevance, failBy } = one.evalCase.metadata ?? {};
      expect(failBy).toBe(failByOf(Number(consistency), Number(relevance), one.label === true));
    }
    const kinds = new Set(cases.map((one) => one.evalCase.metadata?.['failBy']));
    expect(kinds).toEqual(new Set(['none', 'consistency', 'relevance', 'both']));
  });

  it('gives the same cases whenever it runs', () => {
    expect(JSON.stringify(casesOf(parsed().rows))).toBe(JSON.stringify(cases));
  });
});

describe('an excluded article', () => {
  const [excluded = ''] = Object.keys(EXCLUDED);

  /**
   * The annotation file and the copy with a 101st article under the id of the excluded one. The
   * copy lists all its summaries but one: without the exclusion, that summary is dropped as not in
   * the copy.
   */
  const made = () => {
    const extra = systems.map((system) => ({ ...annotationRow(100, system), id: excluded }));
    const listed = systems.filter((system) => system !== 3).map((system) => summaryOf(100, system));
    return rowsOf(`${annotations()}\n${lines(extra)}`, [
      ...copy(),
      { id: excluded, text: 'Article 100.', machine_summaries: listed },
    ]);
  };

  it('counts all its summaries as excluded, whatever else would drop them, and marks its rows', () => {
    const { rows, counts } = made();
    const own = rows.filter((row) => row.articleId === excluded);
    expect(counts).toMatchObject({ summaries: 1616, excluded: 16, noArticle: 0, notInCopy: 0 });
    expect(
      counts.excluded +
        counts.noArticle +
        counts.notInCopy +
        counts.ambiguous +
        counts.tooLong +
        counts.kept,
    ).toBe(counts.summaries);
    // The summary that the copy lacks and the middle band give no row.
    expect(own.length).toBeGreaterThan(0);
    expect(own.length).toBeLessThan(16);
    expect(own.every((row) => row.excluded)).toBe(true);
    expect(rows.some((row) => row.articleId !== excluded && row.excluded)).toBe(false);
    expect(counts.kept).toBe(rows.length - own.length);
  });

  it('gives no case, keeps every other article in its split, and draws the next cases by rank', () => {
    const { rows } = made();
    const plan = casesOf(rows.map((row) => ({ ...row, excluded: false })));
    const cases = casesOf(rows);
    const articleOf = (one: RecipeCase) => String(one.evalCase.metadata?.['group']);
    const splitsOf = (list: readonly RecipeCase[]) =>
      new Map(list.map((one) => [articleOf(one), one.split]));

    // The selection without the exclusion draws the article: the exclusion keeps it out.
    expect(plan.some((one) => articleOf(one) === excluded)).toBe(true);
    expect(cases.some((one) => articleOf(one) === excluded)).toBe(false);

    // No other article changes its split, and no other case moves.
    const before = splitsOf(plan);
    const shared = [...splitsOf(cases)].filter(([article]) => before.has(article));
    expect(shared.length).toBeGreaterThan(0);
    for (const [article, split] of shared) expect(split, article).toBe(before.get(article));
    const ids = new Set(cases.map((one) => one.evalCase.id));
    expect(plan.filter((one) => articleOf(one) !== excluded && !ids.has(one.evalCase.id))).toEqual(
      [],
    );

    // The next cases by rank fill the places: 20 and 100 of each label.
    for (const [split, count] of [
      ['development', 20],
      ['holdout', 100],
    ] as const) {
      for (const label of [true, false]) {
        expect(cases.filter((one) => one.split === split && one.label === label)).toHaveLength(
          count,
        );
      }
    }
  });

  it('lists the article and its reason in the rules of the manifest', () => {
    const { rows, counts } = made();
    expect(specOf(rows, counts).rules).toMatchObject({
      excluded: [
        { article: excluded, reason: 'refused by provider moderation on Anthropic, 2026-11-19' },
      ],
    });
  });
});

describe('the rubric', () => {
  it('is a news rubric that differs from the shipped one', async () => {
    expect(NEWS_RUBRIC.trim()).not.toBe('');
    expect(NEWS_RUBRIC).not.toBe(await shippedRubric('summary-quality'));
    expect(specs().rubric).toBe(NEWS_RUBRIC);
  });

  it('says in the rules what it chose: the source of the ratings, the cap and the strata', () => {
    expect(specs().rules).toMatchObject({
      rubric: expect.stringContaining('news rubric'),
      source: expect.stringContaining('joined on the article id'),
      cap: expect.stringContaining('at most 2 summaries of an article for each label'),
      strata: expect.stringContaining('none'),
      failBy: expect.stringContaining('metadata.failBy'),
    });
  });
});

describe('the converter', () => {
  const converter: Converter = {
    name: 'summeval-news',
    datasets: [SUMMEVAL, SUMMEVAL_ARTICLES],
    async build() {
      const { rows, counts } = parsed();
      return [specOf(rows, counts)];
    },
  };

  it('keeps the set manifest-only: the MIT license does not cover the articles', () => {
    expect(allowsSample(SUMMEVAL)).toBe(false);
    expect(allowsSample(SUMMEVAL_ARTICLES)).toBe(false);
  });

  it('writes the fixture to the folder that Git ignores, records the hash of the rubric, and --check finds it again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'evalmany-summeval-'));
    try {
      const options = {
        cache: join(root, 'cache'),
        samples: join(root, 'samples'),
        manifests: join(root, 'manifests'),
        results: join(root, 'results'),
      };
      const done = await convert(converter, options);
      expect(done.sample).toBe('manifest-only');
      expect(done.folder).toBe(join(root, 'results', 'summeval-news'));
      const manifest = JSON.parse(await readFile(done.manifestFile, 'utf8'));
      expect(manifest.fixtures[0].rubricSha256).toBe(
        createHash('sha256').update(NEWS_RUBRIC).digest('hex'),
      );
      const fixture = JSON.parse(await readFile(done.fixtures[0]?.file ?? '', 'utf8'));
      expect(fixture).toMatchObject({ id: 'summary-quality', real: true, rubric: NEWS_RUBRIC });
      expect(fixture.cases).toHaveLength(240);
      await expect(convert(converter, { ...options, check: true })).resolves.toBeDefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
