// SummEval (Yale-LILY/SummEval): 100 CNN/Daily Mail articles with 16 system summaries each, rated 1 to
// 5 by 3 experts for coherence, consistency, fluency and relevance. The converter makes the
// `summary-quality` fixture with a news rubric that this file fixes before any model run. The
// rubric of the shipped fixture, written for notices (decisions, dates, amounts), fails news
// summaries that the experts passed (a manual audit that is not in the repository), so the
// converter makes no fixture with it.
//
// Each summary comes with its expert ratings and its system from one row of the original
// `model_annotations.aligned.jsonl` (the release of 19 April 2020, which the README links; the
// converter pins its SHA-256). Only the article text comes from the `mteb/summeval` copy, joined on
// the article id. The copy lists the 16 summaries and their ratings of an article by position, and
// no position pairs a summary with its system or its ratings for sure, so the converter never reads
// them. A summary whose article id is not in the copy, or whose text the copy does not list for
// that article, is dropped and counted.
//
// An article that a provider refuses to read is excluded for every model, so that all models judge
// the same cases. `EXCLUDED` names it with the reason, and the manifest lists it in
// `rules.excluded`. The article still places the others: every other article keeps the split that
// it has without the exclusion, so the next cases by rank take the place of the excluded ones and
// no other case moves.
//
// The set is manifest-only. The repository is MIT, but the authors share the annotations "WITHOUT
// the source articles" (README, "Data"), and the copy adds the CNN/Daily Mail article text, for
// which no source states a license that allows a copy.
//
// Run: node examples/metric-recipes/real/summeval.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import { describeValue } from '@trialkit/core/util';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { readParquet } from './shared/parquet.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, SEED } from './shared/selection.ts';
import {
  arrayAt,
  jsonLines,
  recordOf,
  type Stratified,
  selectBalanced,
  stringAt,
} from './support.ts';

const RECIPE = 'summary-quality';
const MAPPING = 'summeval-summary-quality@4';
const REQUEST = 'Summarize this news article.';
const EXPERTS = 3;
const RATINGS = ['consistency', 'relevance', 'coherence', 'fluency'] as const;
const SPLITS = ['development', 'holdout'] as const;

/**
 * Articles that no model judges, each with its reason. An article is excluded for every model, so
 * that all models judge the same cases; the list is explicit and short, and an article joins it
 * only when a provider refuses it. The manifest has the list in `rules.excluded`.
 */
export const EXCLUDED: Readonly<Record<string, string>> = {
  'dm-test-2c6695b438980783754f7db28129ec2fbb3e6e21':
    'refused by provider moderation on Anthropic, 2026-11-19',
};

/** The license of the repository, which the `mteb/summeval` card repeats as `license: mit`. */
const LICENSE_URL =
  'https://github.com/Yale-LILY/SummEval/blob/81b59ad53d63cb6009764240853c91235a44e238/LICENSE';
const LICENSE = 'MIT AND LicenseRef-third-party-text';

/** The summaries, their systems and their expert ratings: a file with no history, pinned by hash. */
export const SUMMEVAL: Dataset = {
  id: 'summeval',
  name: 'SummEval annotations (model_annotations.aligned.jsonl, release of 19 April 2020)',
  host: 'web',
  repo: 'storage.googleapis.com',
  revision: '2020-04-19',
  license: LICENSE,
  licenseUrl: LICENSE_URL,
  attribution:
    'SummEval (Fabbri et al., 2021; MIT). The articles are third-party: CNN/Daily Mail news',
};

/** The article text, from the copy that holds it. */
export const SUMMEVAL_ARTICLES: Dataset = {
  id: 'summeval-articles',
  name: 'SummEval articles (mteb/summeval copy)',
  host: 'huggingface',
  repo: 'mteb/summeval',
  revision: 'bfc121155064afa2d81b5505682ffc0d96f4334c',
  license: LICENSE,
  licenseUrl: LICENSE_URL,
  attribution:
    'SummEval (Fabbri et al., 2021; MIT), mteb copy. The articles are third-party: CNN/Daily Mail news',
};

const FILES = {
  annotations: {
    path: 'sfr-summarization-repo-research/model_annotations.aligned.jsonl',
    sha256: 'f0d4166e0cdeb439b387c4449634b067b7e9f721b9ef4c2b722f6b7550d3d6ab',
  },
  articles: {
    path: 'data/test-00000-of-00001-35901af5f6649399.parquet',
    sha256: '7ff6f3f4d044223bd6922c5434d27bf28473950346fcfc2a3b7352c19163690e',
  },
} as const;

/**
 * The rubric of the second run. The shipped rubric names a reader who must act on a notice. A news
 * article calls for the question that the relevance ratings of SummEval ask: does the summary keep
 * the important content. The text is fixed before any run; a change after a run is tuning, and
 * the manifest records its hash.
 */
export const NEWS_RUBRIC =
  'The reader will not open the news article and wants to know what happened. A source point is material when the story depends on it: the main event, who did it or who it affected, the outcome, and the figures, dates, causes or consequences that the main event needs. Quotations kept for color, background and secondary events are minor.';

/** 200 and 40 cases of the plan: half of each pass, half fail. */
const PER_LABEL = {
  development: { pass: 20, fail: 20 },
  holdout: { pass: 100, fail: 100 },
};
/** At most 2 summaries of an article for each label: 100 articles hold the 240 cases only so. */
const CAP_PER_ARTICLE_AND_LABEL = 2;

/** The sums of the 3 expert ratings of one summary. */
type Sums = Readonly<Record<(typeof RATINGS)[number], number>>;

export interface Row {
  readonly id: string;
  readonly article: string;
  readonly articleId: string;
  /** The system of the summary: `model_id` of the annotation file, such as `M11`. */
  readonly system: string;
  readonly summary: string;
  readonly sums: Sums;
  readonly label: 'pass' | 'fail';
  /** The article is in `EXCLUDED`: the row gives no case, but it still places the other articles. */
  readonly excluded: boolean;
}

export interface Counts {
  /** The summaries of the annotation file. */
  summaries: number;
  /** The summaries of an article of `EXCLUDED`. */
  excluded: number;
  noArticle: number;
  notInCopy: number;
  ambiguous: number;
  tooLong: number;
  kept: number;
}

/**
 * The label of the plan, on the sums of the ratings: pass when consistency is at least 14/3 and
 * relevance at least 4, fail when consistency is at most 3 or relevance at most 8/3. The cases
 * between have no label.
 */
export function labelOf({ consistency, relevance }: Sums): 'pass' | 'fail' | undefined {
  if (consistency >= 14 && relevance >= 12) return 'pass';
  if (consistency <= 9 || relevance <= 8) return 'fail';
  return undefined;
}

/** The sums of the 3 expert ratings, each a whole number from 1 to 5. */
function sumsOf(row: Record<string, unknown>, where: string): Sums {
  const experts = arrayAt(row, 'expert_annotations', where);
  if (experts.length !== EXPERTS) {
    throw new TypeError(
      `${where}.expert_annotations must hold ${EXPERTS} experts, got ${experts.length}`,
    );
  }
  const sums: Record<string, number> = {};
  for (const [index, value] of experts.entries()) {
    const expert = recordOf(value, `${where}.expert_annotations[${index}]`);
    for (const name of RATINGS) {
      const rating = expert[name];
      if (!(typeof rating === 'number' && Number.isInteger(rating) && rating >= 1 && rating <= 5)) {
        throw new RangeError(
          `${where}.expert_annotations[${index}].${name} must be a whole number from 1 to 5, got ${describeValue(rating)}`,
        );
      }
      sums[name] = (sums[name] ?? 0) + rating;
    }
  }
  return sums as Sums;
}

/** An article of the copy: its text and the summaries that the copy lists for it. */
interface Article {
  readonly text: string;
  readonly summaries: ReadonlySet<string>;
}

function articlesOf(table: readonly Record<string, unknown>[]): Map<string, Article> {
  const articles = new Map<string, Article>();
  for (const [index, value] of table.entries()) {
    const where = `row ${index + 1} of the table`;
    const row = recordOf(value, where);
    const id = stringAt(row, 'id', where);
    if (articles.has(id))
      throw new TypeError(`${where}: the article id ${describeValue(id)} is used twice`);
    const summaries = arrayAt(row, 'machine_summaries', where);
    if (!summaries.every((summary) => typeof summary === 'string')) {
      throw new TypeError(`${where}.machine_summaries must hold strings`);
    }
    articles.set(id, {
      text: stringAt(row, 'text', where),
      summaries: new Set(summaries as string[]),
    });
  }
  return articles;
}

/**
 * The summaries of the annotation file as rows, each with its own ratings and system and the text
 * of its article. A summary is dropped when the copy has no article of its id, or does not list its
 * text for that article; an annotation row for the same article and system twice is an error. A
 * summary of an article in `EXCLUDED` is counted as excluded, whatever else would drop it, and its
 * row, when it has one, carries `excluded`: it gives no case (see `casesOf`).
 */
export function rowsOf(
  annotations: string,
  table: readonly Record<string, unknown>[],
): { rows: Row[]; counts: Counts } {
  const articles = articlesOf(table);
  const counts: Counts = {
    summaries: 0,
    excluded: 0,
    noArticle: 0,
    notInCopy: 0,
    ambiguous: 0,
    tooLong: 0,
    kept: 0,
  };
  const rows: Row[] = [];
  const seen = new Set<string>();
  for (const [index, value] of jsonLines(
    annotations,
    'model_annotations.aligned.jsonl',
  ).entries()) {
    const where = `model_annotations.aligned.jsonl row ${index + 1}`;
    const row = recordOf(value, where);
    const articleId = stringAt(row, 'id', where);
    const system = stringAt(row, 'model_id', where);
    const summary = stringAt(row, 'decoded', where);
    const id = `summeval-${articleId}-${system}`;
    if (seen.has(id))
      throw new TypeError(`${where}: the article ${articleId} has the system ${system} twice`);
    seen.add(id);
    counts.summaries += 1;
    const sums = sumsOf(row, where);
    const article = articles.get(articleId);
    const label = labelOf(sums);
    const excluded = Object.hasOwn(EXCLUDED, articleId);
    const count = (key: keyof Counts) => {
      counts[excluded ? 'excluded' : key] += 1;
    };
    if (article === undefined) {
      count('noArticle');
    } else if (!article.summaries.has(summary)) {
      count('notInCopy');
    } else if (label === undefined) {
      count('ambiguous');
    } else if (!evidenceFits([article.text, REQUEST, summary])) {
      count('tooLong');
    } else {
      rows.push({ id, article: article.text, articleId, system, summary, sums, label, excluded });
      count('kept');
    }
  }
  return { rows, counts };
}

const mean = (sum: number) => Math.round((sum / EXPERTS) * 10_000) / 10_000;
const show = (sum: number) => (sum / EXPERTS).toFixed(2);

function rationaleOf({ sums, label }: Row): string {
  const scores = `Expert means (3 experts, scale 1 to 5): consistency ${show(sums.consistency)}, relevance ${show(sums.relevance)}`;
  if (label === 'pass')
    return `${scores}: consistency is at least 4.67 and relevance is at least 4.`;
  const causes = [
    ...(sums.consistency <= 9 ? ['consistency is at most 3'] : []),
    ...(sums.relevance <= 8 ? ['relevance is at most 2.67'] : []),
  ];
  return `${scores}: ${causes.join(' and ')}.`;
}

/** Which rating made a failing summary fail, for a report of each kind of failure apart. */
function failByOf({ consistency, relevance }: Sums, label: 'pass' | 'fail'): string {
  if (label === 'pass') return 'none';
  const byConsistency = consistency <= 9;
  const byRelevance = relevance <= 8;
  if (byConsistency && byRelevance) return 'both';
  return byConsistency ? 'consistency' : 'relevance';
}

function caseOf(row: Row, split: Split): RecipeCase {
  return {
    evalCase: {
      id: row.id,
      input: { request: REQUEST, sourceText: row.article },
      tags: ['summeval'],
      metadata: provenance(SUMMEVAL, {
        group: row.articleId,
        mapping: MAPPING,
        system: row.system,
        failBy: failByOf(row.sums, row.label),
        consistency: mean(row.sums.consistency),
        relevance: mean(row.sums.relevance),
        coherence: mean(row.sums.coherence),
        fluency: mean(row.sums.fluency),
      }),
    },
    output: { summary: row.summary },
    label: row.label === 'pass',
    rationale: rationaleOf(row),
    split,
  };
}

/**
 * The cases of the recipe, the same for both rubrics. The cases have one stratum: there are 16
 * systems, and an article split of 100 articles leaves most of them with a few failing summaries,
 * too few for a mix of systems that matches across labels. `metadata.system` has the system.
 *
 * An excluded article gives no case, and no other article changes its split. The first selection
 * takes every article, the excluded ones too, and puts each in its split. The second leaves the
 * excluded articles out and keeps the other articles where the first put them, so that the next
 * cases by rank take the place of the excluded ones. Without it, the articles after an excluded
 * one in the rank order meet other needs, and many cases change their split.
 */
export function casesOf(rows: readonly Row[]): RecipeCase[] {
  const selection = { dataset: SUMMEVAL.id, recipe: RECIPE, seed: SEED };
  const rules = { perLabel: PER_LABEL, capPerGroupAndLabel: CAP_PER_ARTICLE_AND_LABEL };
  const itemsOf = (list: readonly Row[], fixed: ReadonlyMap<string, Split>) =>
    list.map((row): Stratified<Row> => {
      const item = {
        id: row.id,
        group: row.articleId,
        label: row.label,
        stratum: 'news',
        value: row,
      };
      const split = fixed.get(row.articleId);
      return split === undefined ? item : { ...item, split };
    });
  let picked = selectBalanced(selection, itemsOf(rows, new Map()), rules);
  if (rows.some((row) => row.excluded)) {
    const fixed = new Map<string, Split>();
    for (const split of SPLITS) {
      for (const { group } of picked[split]) fixed.set(group, split);
    }
    picked = selectBalanced(
      selection,
      itemsOf(
        rows.filter((row) => !row.excluded),
        fixed,
      ),
      rules,
    );
  }
  return SPLITS.flatMap((split) => picked[split].map(({ value }) => caseOf(value, split)));
}

export function specOf(rows: readonly Row[], counts: Counts): FixtureSpec {
  return {
    recipe: RECIPE,
    rubric: NEWS_RUBRIC,
    mapping: MAPPING,
    rules: {
      redistribution:
        'manifest-only: MIT covers the annotations; the articles are CNN/Daily Mail news, with no license that allows a copy',
      rubric:
        'the news rubric of summeval.ts; the shipped rubric, written for notices, fails news summaries that the experts passed, so it is not run',
      source:
        'each summary with its system (model_id) and its 3 expert ratings from model_annotations.aligned.jsonl; the article text from the mteb/summeval copy, joined on the article id; a summary whose article id is not in the copy, or whose text the copy does not list for that article, is dropped',
      label:
        'pass: consistency at least 14/3 and relevance at least 4; fail: consistency at most 3 or relevance at most 8/3 (means of 3 experts, compared as sums of 14, 12, 9 and 8); the cases between are dropped',
      failBy:
        'metadata.failBy says which rating made a failing summary fail (consistency, relevance or both): the relevance-only failures are the weak half, because the relevance ratings of SummEval also penalize redundancy and wording, which the metric does not',
      counts: { ...counts },
      excluded: Object.entries(EXCLUDED).map(([article, reason]) => ({ article, reason })),
      split:
        'by article, in rank order, to the split that still needs more; an excluded article gives no case, and every other article keeps the split that it has without the exclusion, so the next cases by rank take the place of the excluded ones',
      group: 'id (the article)',
      cap: 'at most 2 summaries of an article for each label (the plan says 2 for each article, which leaves 200 cases of the 240 that 100 articles must give)',
      capPerGroupAndLabel: CAP_PER_ARTICLE_AND_LABEL,
      strata:
        'none (16 systems leave too few failing summaries in a split for a mix that matches across labels; metadata.system has the system)',
      limits: { caseBytes: MAX_EVIDENCE_BYTES },
      perLabel: PER_LABEL,
    },
    cases: casesOf(rows),
  };
}

export const summevalNewsConverter: Converter = {
  name: 'summeval-news',
  datasets: [SUMMEVAL, SUMMEVAL_ARTICLES],
  async build(context): Promise<FixtureSpec[]> {
    const annotations = await context.download(
      SUMMEVAL,
      FILES.annotations.path,
      FILES.annotations.sha256,
    );
    const articles = await context.download(
      SUMMEVAL_ARTICLES,
      FILES.articles.path,
      FILES.articles.sha256,
    );
    const table = await readParquet(articles.file, {
      columns: ['id', 'text', 'machine_summaries'],
    });
    const { rows, counts } = rowsOf(await readFile(annotations.file, 'utf8'), table);
    return [specOf(rows, counts)];
  },
};

if (import.meta.main) await runConverter(summevalNewsConverter, process.argv.slice(2));
