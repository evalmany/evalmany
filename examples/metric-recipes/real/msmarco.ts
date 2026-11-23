// MS MARCO v2.1 question answering (Microsoft): Bing queries, 10 passages each, and a human answer.
// Annotators marked the passages that support their answer (`is_selected`) and never judged the
// others, and the others often support it too (14.5% in a manual audit that is not in the
// repository). A case has the query, the human answer as the reference and 5 passages: the selected
// one and 4 hard negatives, unselected passages of the same query that share little with the
// answer, with the selected one first (`pass`) or at position 2 to 5 (`fail`), the label of the
// `context-ranking` recipe. The terms of MS MARCO allow non-commercial research only, so this set
// stays manifest-only: the converter rebuilds it in the folder that Git ignores.
//
// Words cannot detect a passage that only implies the answer, and a negative can still support it
// in part: a blind read of 142 passages that the filter keeps found 6 (4%), so a person re-reads 50
// items before a paid run. A guess from the words of the query alone puts the selected passage
// strictly first in 83 of the 240 cases. Neither count is in the repository.
//
// Run: node examples/metric-recipes/real/msmarco.ts [--cache DIR] [--check] [--rewrite-manifest]
import type { Metadata } from '@trialkit/core';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { readParquet } from './shared/parquet.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, rankOf, SEED } from './shared/selection.ts';
import { inStratum, NO_STRATUM, perStratum } from './strata.ts';
import {
  arrayAt,
  numberAt,
  recordOf,
  type Stratified,
  selectBalanced,
  shippedRubric,
  stringAt,
} from './support.ts';

const REVISION = 'a47ee7aae8d7d466ba15f9f0bfac3b3681087b3a';
const RECIPE = 'context-ranking';
const MAPPING = 'msmarco-context-ranking@2';

/** The terms say: "intended for non-commercial research purposes only". */
export const MSMARCO: Dataset = {
  id: 'msmarco',
  name: 'MS MARCO v2.1 question answering',
  host: 'huggingface',
  repo: 'microsoft/ms_marco',
  revision: REVISION,
  license: 'LicenseRef-MSMARCO-NonCommercial',
  licenseUrl: 'https://microsoft.github.io/msmarco/',
  attribution:
    'MS MARCO (Bajaj et al., Microsoft, 2016): non-commercial research purposes only; passages come from web documents that Microsoft may not own',
};

/** The validation file, with the SHA-256 that Hugging Face lists for it. */
export const MSMARCO_FILE = {
  path: 'v2.1/validation-00000-of-00001.parquet',
  sha256: 'a07a87f483e602f5812573bff45109e5cbd934773c1c364366f176dd791e44d7',
} as const;

export const MSMARCO_COLUMNS = ['query', 'query_id', 'query_type', 'answers', 'passages'] as const;

/** The passages of a list: the selected one and this many others. */
const OTHER_PASSAGES = 4;
/** The placeholder answer of a query that has none. */
const NO_ANSWER = 'No Answer Present.';

const ENGLISH_WORDS = new Set(
  'the of and to in is for that with are was it on as by this from at be or an have not which can'.split(
    ' ',
  ),
);

/**
 * True when the texts look like English: nearly all letters are Latin, and at least 4 different
 * common English words occur. It drops queries in other scripts and languages, not dialects.
 */
export function looksEnglish(texts: readonly string[]): boolean {
  const text = texts.join(' ');
  const letters = text.replace(/\P{L}/gu, '').length;
  const latin = text.replace(/[^A-Za-z]/g, '').length;
  if (letters === 0 || latin / letters < 0.9) return false;
  const words = new Set<string>();
  for (const word of text.toLowerCase().match(/[a-z']+/g) ?? []) {
    if (ENGLISH_WORDS.has(word)) words.add(word);
  }
  return words.size >= 4;
}

export interface MsmarcoRow {
  readonly queryId: number;
  readonly query: string;
  readonly queryType: string;
  /** The human answers, without the placeholder of a query that has none. */
  readonly answers: readonly string[];
  readonly passages: readonly string[];
  /** The index of the selected passage, when exactly one is selected. */
  readonly selected: number | undefined;
}

/** The rows of the validation file, as `readParquet` gives them. */
export function msmarcoRows(table: readonly Record<string, unknown>[]): MsmarcoRow[] {
  return table.map((raw, index) => {
    const where = `MS MARCO row ${index + 1}`;
    const row = recordOf(raw, where);
    const passages = recordOf(row['passages'], `${where}.passages`);
    const flags = arrayAt(passages, 'is_selected', `${where}.passages`);
    const texts = arrayAt(passages, 'passage_text', `${where}.passages`);
    if (flags.length !== texts.length || texts.some((text) => typeof text !== 'string')) {
      throw new TypeError(`${where}: passages must have a text for each flag`);
    }
    const chosen = flags.flatMap((flag, at) => (flag === 1 ? [at] : []));
    const answers = arrayAt(row, 'answers', where).filter(
      (answer): answer is string => typeof answer === 'string' && answer !== NO_ANSWER,
    );
    return {
      queryId: numberAt(row, 'query_id', where),
      query: stringAt(row, 'query', where).trim(),
      queryType: stringAt(row, 'query_type', where),
      answers: answers.map((answer) => answer.trim()).filter((answer) => answer !== ''),
      passages: texts.map((text) => String(text).trim()),
      selected: chosen.length === 1 ? chosen[0] : undefined,
    };
  });
}

/** The words and numbers of a text in lowercase, one space between them and one at each end. */
export const wordsOf = (text: string): string =>
  ` ${text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;

/** The query types of the data: the strata of each class. */
export const QUERY_TYPES = ['DESCRIPTION', 'ENTITY', 'LOCATION', 'NUMERIC', 'PERSON'] as const;

/** The position of the selected passage in the list of a case: 1 passes, 2 to 5 fail. */
export interface Ranking {
  readonly row: MsmarcoRow;
  /** The index of the selected passage in the list of the row. */
  readonly selected: number;
  readonly position: number;
  /** The 5 passages of the list: the selected one at `position`, and 4 negatives. */
  readonly passages: readonly string[];
  /** The indexes, in the list of the row, of the 4 negatives, in the order of the file. */
  readonly negatives: readonly number[];
}

const FUNCTION_WORDS = new Set(
  'a an the of and or to in on at by for from with as is are was were be been it its this that these those i you he she we they not no yes can will would should may might has have had do does did if then than so such which who whom what when where why how'.split(
    ' ',
  ),
);

const contentWords = (text: string) =>
  wordsOf(text)
    .trim()
    .split(' ')
    .filter((word) => word !== '' && !FUNCTION_WORDS.has(word));

/**
 * The share of the content words of an answer that a passage holds, for the answer where it is the
 * largest. An answer without a content word counts as held. The answer of a person is a sentence,
 * so this is a lexical proxy for "the passage contains the answer".
 */
export function answerRecall(passage: string, answers: readonly string[]): number {
  const held = new Set(contentWords(passage));
  const shares = answers.map((answer) => {
    const words = [...new Set(contentWords(answer))];
    return words.length === 0 ? 1 : words.filter((word) => held.has(word)).length / words.length;
  });
  return Math.max(0, ...shares);
}

/** The selected passage holds at least this share of the content words of the reference answer. */
export const MIN_RECALL = 0.75;

/** A negative holds less than this share of the content words of every answer. */
export const MAX_NEGATIVE_RECALL = 0.3;

/**
 * The 4 negatives of a row: passages of the same query that hold less than `MAX_NEGATIVE_RECALL`
 * of the content words of every answer, chosen by rank and kept in the order of the file. Bing
 * returned them for the query, so they are topical, yet they share little with the answer. The
 * selected passage is never one of them: it holds at least `MIN_RECALL` of the reference. Empty
 * when fewer than 4 qualify.
 */
function negativesOf(row: MsmarcoRow): number[] {
  const selection = { dataset: MSMARCO.id, recipe: RECIPE, seed: SEED };
  const eligible = row.passages.flatMap((text, at) =>
    answerRecall(text, row.answers) < MAX_NEGATIVE_RECALL ? [at] : [],
  );
  if (eligible.length < OTHER_PASSAGES) return [];
  return eligible
    .map((at) => ({ at, rank: rankOf(selection, `${row.queryId}|negative|${at}`) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .slice(0, OTHER_PASSAGES)
    .map(({ at }) => at)
    .sort((a, b) => a - b);
}

/** The rows that make no case, counted by the first check that each one fails. */
export interface Dropped {
  /** No human answer other than the placeholder: a query without an answer has no selected passage. */
  noAnswer: number;
  /** Two or more selected passages (a row without one has no answer). */
  noSingleSelected: number;
  /** The selected passage holds less than `MIN_RECALL` of the content words of the reference. */
  selectedLacksAnswer: number;
  /** Fewer than 4 unselected passages hold less than `MAX_NEGATIVE_RECALL` of every answer. */
  fewerThanFourNegatives: number;
  notEnglish: number;
  tooLong: number;
}
type Drop = keyof Dropped;

const noDrops = (): Dropped => ({
  noAnswer: 0,
  noSingleSelected: 0,
  selectedLacksAnswer: 0,
  fewerThanFourNegatives: 0,
  notEnglish: 0,
  tooLong: 0,
});

/**
 * The ranking that a row makes, with its variant fixed by the rank of the query: a fifth of the
 * queries put the selected passage first (`pass`), and the others put it at 2 to 5 (`fail`); the
 * other 4 passages are negatives. The first check that the row fails, when it makes none.
 */
function rankingOf(row: MsmarcoRow): Ranking | Drop {
  const [reference] = row.answers;
  if (reference === undefined) return 'noAnswer';
  if (row.selected === undefined) return 'noSingleSelected';
  const chosen = row.passages[row.selected] ?? '';
  if (answerRecall(chosen, [reference]) < MIN_RECALL) return 'selectedLacksAnswer';
  const negatives = negativesOf(row);
  if (negatives.length === 0) return 'fewerThanFourNegatives';
  const selection = { dataset: MSMARCO.id, recipe: RECIPE, seed: SEED };
  const variant = Number.parseInt(rankOf(selection, `${row.queryId}|variant`).slice(0, 8), 16) % 5;
  const position = variant + 1;
  const others = negatives.map((at) => row.passages[at] ?? '');
  const passages = [...others.slice(0, position - 1), chosen, ...others.slice(position - 1)];
  if (!looksEnglish([row.query, ...passages])) return 'notEnglish';
  if (!evidenceFits([row.query, reference, ...passages])) return 'tooLong';
  return { row, selected: row.selected, position, passages, negatives };
}

/** The rankings of the rows as candidates of the labels `pass` and `fail`, and the rows dropped. */
export interface Pool {
  readonly candidates: Stratified<Ranking>[];
  readonly dropped: Dropped;
}

export function msmarcoPool(rows: readonly MsmarcoRow[]): Pool {
  const dropped = noDrops();
  const candidates = rows.flatMap((row) => {
    const ranking = rankingOf(row);
    if (typeof ranking === 'string') {
      dropped[ranking] += 1;
      return [];
    }
    return [
      {
        id: `msmarco-${row.queryId}`,
        group: String(row.queryId),
        label: inStratum(ranking.position === 1 ? 'pass' : 'fail', row.queryType),
        stratum: NO_STRATUM,
        value: ranking,
      },
    ];
  });
  return { candidates, dropped };
}

const percent = (share: number) => `${Math.round(share * 100)}%`;

function rationaleOf({ position }: Ranking): string {
  const negatives = `The other four passages are unselected passages of the same query that hold under ${percent(MAX_NEGATIVE_RECALL)} of the content words of the answer, so none is expected to support it`;
  if (position === 1) {
    return `The annotators selected the first passage as supporting the answer. ${negatives}.`;
  }
  return `The annotators selected the passage at position ${position} as supporting the answer. ${negatives}, so the relevant passage comes after ${position - 1} irrelevant one${position === 2 ? '' : 's'}.`;
}

/** The case of a ranking for the `context-ranking` fixture. */
export function msmarcoCase(ranking: Ranking, split: Split): RecipeCase {
  const { row, selected, position, passages, negatives } = ranking;
  const metadata: Metadata = provenance(MSMARCO, {
    group: String(row.queryId),
    mapping: MAPPING,
    sourceId: String(row.queryId),
    datasetSplit: 'validation',
    queryType: row.queryType,
    selectedPosition: position,
    selectedIndex: selected,
    negativeIndexes: negatives.join(','),
  });
  return {
    evalCase: {
      id: `msmarco-${row.queryId}`,
      input: { question: row.query },
      expected: { referenceAnswer: row.answers[0] ?? '' },
      tags: [MSMARCO.id, position === 1 ? 'pass' : 'fail', row.queryType.toLowerCase()],
      metadata,
    },
    output: { retrievedContexts: [...passages] },
    label: position === 1,
    rationale: rationaleOf(ranking),
    split,
  };
}

type Counts = Readonly<Record<Split, Readonly<Record<string, number>>>>;

/** Cases of each label and split: the 200 and 40 of the plan over the two labels. */
const TOTALS = {
  development: { pass: 20, fail: 20 },
  holdout: { pass: 100, fail: 100 },
};
/** The same counts in equal parts over the query types. */
const PER_LABEL: Counts = {
  development: perStratum(TOTALS.development, QUERY_TYPES),
  holdout: perStratum(TOTALS.holdout, QUERY_TYPES),
};

/** The fixture of the rankings that the rows make, in the counts of `perLabel`. */
export function msmarcoFixture(
  rows: readonly MsmarcoRow[],
  rubric: string,
  perLabel: Counts = PER_LABEL,
): FixtureSpec {
  const { candidates, dropped } = msmarcoPool(rows);
  const picked = selectBalanced({ dataset: MSMARCO.id, recipe: RECIPE, seed: SEED }, candidates, {
    perLabel,
  });
  const cases = (['development', 'holdout'] as const).flatMap((split) =>
    picked[split].map(({ value }) => msmarcoCase(value, split)),
  );
  return {
    recipe: RECIPE,
    rubric,
    mapping: MAPPING,
    rules: {
      redistribution: 'manifest-only: non-commercial research purposes only',
      file: MSMARCO_FILE.path,
      label:
        'the selected passage first passes; at position 2 to 5 it fails; a fifth of the queries pass, the variant of each query is fixed by its rank',
      reference: 'the first human answer',
      lists: `the selected passage and 4 hard negatives: unselected passages of the same query that hold under ${percent(MAX_NEGATIVE_RECALL)} of the content words of every answer, chosen by rank and kept in the order of the file`,
      filters: [
        'exactly one selected passage',
        'a human answer other than "No Answer Present."',
        `the selected passage holds at least ${percent(MIN_RECALL)} of the content words of the reference (a lexical proxy for "contains the answer")`,
        'at least 4 negatives: a query with fewer is dropped',
        'English: 90% Latin letters and 4 common English words',
      ],
      rows: rows.length,
      candidates: candidates.length,
      dropped,
      group: 'query id',
      cap: '1 per query',
      strata: 'equal parts over the 5 query types',
      perLabel: TOTALS,
      limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
    },
    cases,
  };
}

export const msmarcoConverter: Converter = {
  name: 'msmarco',
  datasets: [MSMARCO],
  async build(context): Promise<FixtureSpec[]> {
    const { file } = await context.download(MSMARCO, MSMARCO_FILE.path, MSMARCO_FILE.sha256);
    const rows = msmarcoRows(await readParquet(file, { columns: MSMARCO_COLUMNS }));
    return [msmarcoFixture(rows, await shippedRubric(RECIPE))];
  },
};

if (import.meta.main) await runConverter(msmarcoConverter, process.argv.slice(2));
