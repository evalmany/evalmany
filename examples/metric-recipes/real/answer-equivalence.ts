// Answer Equivalence (Bulian et al., EMNLP 2022): SQuAD questions, a reference answer and the span
// that a reader (BiDAF, XLNet or Luke) predicted, with human ratings. This converter makes an
// `answer-correctness` fixture of the pairs that a rater did not find identical.
//
// Each rater answers four yes/no questions about the second answer: (1) is it completely different,
// (2) would it convey at least the same information in place of the reference, (3) does it remove
// important information, (4) does it add misleading or excessive superfluous information. The
// dataset calls a pair equivalent when (1) is no and (2) is yes. The mapping:
//   pass = equivalent;
//   fail = completely different (1 yes), or the answer removes important information (3 yes).
// The metric lets an added claim pass, so a pair that a rater failed for (4) is dropped, and so is a
// pair whose raters disagree on the label or on why it fails. The raters also saw the passage,
// which the judge does not; the authors found that only 2% to 3% of the pairs need it.
//
// The repository is Apache-2.0 and the text is SQuAD (CC BY-SA 4.0) from English Wikipedia. The
// source splits `ae_dev` and `ae_test` share no document, so they are development and holdout.
//
// Run: node examples/metric-recipes/real/answer-equivalence.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import type { Metadata } from '@evalmany/core';
import { describeValue, trimText } from '@evalmany/core/util';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { BuildContext, Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { earlierRule, type Rerun } from './shared/earlier.ts';
import { sha256 } from './shared/hash.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, SEED } from './shared/selection.ts';
import { inStratum, NO_STRATUM } from './strata.ts';
import {
  jsonLines,
  numberAt,
  recordOf,
  type Stratified,
  selectBalanced,
  shippedRubric,
  stringAt,
} from './support.ts';

const REVISION = '5032298f3fe69bebab4a013de5606231a948cebc';
const RECIPE = 'answer-correctness';
const MAPPING = 'answer-equivalence-correctness@1';

export const ANSWER_EQUIVALENCE: Dataset = {
  id: 'answer-equivalence',
  name: 'Answer Equivalence dataset',
  host: 'github',
  repo: 'google-research-datasets/answer-equivalence-dataset',
  revision: REVISION,
  license: 'Apache-2.0',
  licenseUrl: `https://github.com/google-research-datasets/answer-equivalence-dataset/blob/${REVISION}/LICENSE`,
  attribution:
    'Jannis Bulian, Christian Buck, Wojciech Gajewski, Benjamin Börschinger and Tal Schuster, Tomayto, Tomahto. Beyond Token-level Answer Equivalence for Question Answering Evaluation (EMNLP 2022); Apache-2.0 covers their ratings and compilation',
};

/** The questions, references and candidates are SQuAD text: the notice credits it next to the ratings. */
export const ANSWER_EQUIVALENCE_TEXT: Dataset = {
  id: 'answer-equivalence-text',
  name: 'SQuAD text in the Answer Equivalence dataset (English Wikipedia)',
  host: 'github',
  repo: 'google-research-datasets/answer-equivalence-dataset',
  revision: REVISION,
  license: 'CC-BY-SA-4.0',
  licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
  attribution:
    'SQuAD (Rajpurkar et al., Stanford) questions and answers over English Wikipedia text, CC BY-SA 4.0, through the Answer Equivalence dataset of Google Research',
};

/** SHA-256 of each file at the pinned revision, and the split that it makes. */
export const ANSWER_EQUIVALENCE_FILES = {
  development: {
    path: 'v1/ae_dev.jsonl',
    sha256: '9ec7b8f1136a0363753fbbde0d73c32e5cf26551938378eda27d1c860743cd9f',
  },
  holdout: {
    path: 'v1/ae_test.jsonl',
    sha256: '7470acdfae03fa662740fb453b508de4e2c4dd1ec113a49142c017d59554202f',
  },
} as const;

/** Why a candidate is not equivalent: it is a different answer, or it leaves out information. */
type Kind = 'equivalent' | 'different' | 'removes';

export interface AnswerEquivalenceRow {
  readonly id: string;
  readonly source: Split;
  readonly qid: string;
  readonly goldIndex: number;
  readonly question: string;
  readonly reference: string;
  readonly answer: string;
  readonly label: boolean;
  readonly kind: Kind;
  /** The raters of the pair. */
  readonly ratings: number;
}

export interface AnswerEquivalenceParsed {
  readonly rows: AnswerEquivalenceRow[];
  readonly dropped: {
    /** Pairs whose raters gave different labels. */
    disagreement: number;
    /** Pairs that a rater failed for adding superfluous or misleading information. */
    superfluous: number;
    /** Failing pairs whose raters do not all give the same one reason, completely different or information removed. */
    unclearReason: number;
    blank: number;
    bytes: number;
  };
}

type Answers = readonly ('yes' | 'no' | 'null')[];

interface Pair {
  readonly qid: string;
  readonly goldIndex: number;
  readonly question: string;
  readonly reference: string;
  readonly answer: string;
  readonly labels: Set<string>;
  readonly ratings: Answers[];
}

function ratingOf(value: unknown, where: string): Answers {
  const answers = value as unknown[];
  if (
    !Array.isArray(answers) ||
    answers.length !== 4 ||
    answers.some((item) => item !== 'yes' && item !== 'no' && item !== 'null')
  ) {
    throw new TypeError(
      `${where}.raw_rating must be four of yes, no and null, got ${describeValue(value)}`,
    );
  }
  return answers as Answers;
}

interface Rated {
  readonly qid: string;
  readonly goldIndex: number;
  readonly question: string;
  readonly reference: string;
  readonly answer: string;
  readonly label: string;
  readonly rating: Answers;
}

/** The fields of one rating, checked. */
function ratedOf(value: unknown, where: string): Rated {
  const row = recordOf(value, where);
  const label = stringAt(row, 'label', where);
  if (label !== 'equivalent' && label !== 'not equivalent') {
    throw new TypeError(
      `${where}.label must be equivalent or not equivalent, got ${describeValue(label)}`,
    );
  }
  return {
    qid: stringAt(row, 'qid', where),
    goldIndex: numberAt(row, 'gold_index', where),
    question: stringAt(row, 'question', where),
    reference: stringAt(row, 'reference', where),
    answer: stringAt(row, 'candidate', where),
    label,
    rating: ratingOf(row['raw_rating'], where),
  };
}

/** The pairs of one file, each with every rating of it: the raters of one pair share a key. */
function pairsOf(fileText: string, source: Split): Pair[] {
  const pairs = new Map<string, Pair>();
  for (const [index, value] of jsonLines(fileText, source).entries()) {
    const { label, rating, ...fields } = ratedOf(value, `${source} line ${index + 1}`);
    const key = JSON.stringify([fields.qid, fields.goldIndex, fields.reference, fields.answer]);
    const pair = pairs.get(key) ?? { ...fields, labels: new Set<string>(), ratings: [] };
    pair.labels.add(label);
    pair.ratings.push(rating);
    pairs.set(key, pair);
  }
  return [...pairs.values()];
}

/** The label of a pair from its ratings, or why it has none. */
function classified(
  pair: Pair,
): { label: boolean; kind: Kind } | keyof AnswerEquivalenceParsed['dropped'] {
  if (pair.labels.size > 1) return 'disagreement';
  if (pair.ratings.some((rating) => rating[3] === 'yes')) return 'superfluous';
  if (pair.labels.has('equivalent')) return { label: true, kind: 'equivalent' };
  if (pair.ratings.every((rating) => rating[0] === 'yes'))
    return { label: false, kind: 'different' };
  const removes = pair.ratings.every((rating) => rating[0] === 'no' && rating[2] === 'yes');
  return removes ? { label: false, kind: 'removes' } : 'unclearReason';
}

const SOURCE_NAMES = { development: 'dev', holdout: 'test' } as const;

/** The row of a pair, or why it is dropped. */
function rowOf(
  pair: Pair,
  source: Split,
): AnswerEquivalenceRow | keyof AnswerEquivalenceParsed['dropped'] {
  const result = classified(pair);
  if (typeof result === 'string') return result;
  if (trimText(pair.answer) === '' || trimText(pair.reference) === '') return 'blank';
  if (!evidenceFits([pair.question, pair.reference, pair.answer])) return 'bytes';
  return {
    id: `ae-${SOURCE_NAMES[source]}-${pair.qid}-${pair.goldIndex}-${sha256(pair.answer).slice(0, 8)}`,
    source,
    qid: pair.qid,
    goldIndex: pair.goldIndex,
    question: pair.question,
    reference: pair.reference,
    answer: pair.answer,
    ratings: pair.ratings.length,
    ...result,
  };
}

/** Both files: the pairs with one clear label, in the order of their files. */
export function answerEquivalenceRows(
  files: Readonly<Record<Split, string>>,
): AnswerEquivalenceParsed {
  const rows: AnswerEquivalenceRow[] = [];
  const dropped = { disagreement: 0, superfluous: 0, unclearReason: 0, blank: 0, bytes: 0 };
  for (const source of ['development', 'holdout'] as const) {
    for (const pair of pairsOf(files[source], source)) {
      const made = rowOf(pair, source);
      if (typeof made === 'string') dropped[made] += 1;
      else rows.push(made);
    }
  }
  return { rows, dropped };
}

const RATIONALE: Record<Kind, string> = {
  equivalent: 'The raters judged the candidate equivalent to the reference for this question.',
  different: 'The raters judged the candidate a completely different answer from the reference.',
  removes:
    'The raters judged that the candidate leaves out important information of the reference.',
};

/** The case of a pair for the `answer-correctness` fixture. */
export function answerEquivalenceCase(
  row: AnswerEquivalenceRow,
  split: Split,
  mapping: string = MAPPING,
): RecipeCase {
  const metadata: Metadata = provenance(ANSWER_EQUIVALENCE, {
    group: row.qid,
    mapping,
    qid: row.qid,
    goldIndex: row.goldIndex,
    sourceSplit: row.source,
    kind: row.kind,
    ratings: row.ratings,
  });
  return {
    evalCase: {
      id: row.id,
      input: { question: row.question },
      expected: { referenceAnswer: row.reference },
      tags: [ANSWER_EQUIVALENCE.id, row.kind],
      metadata,
    },
    output: { answer: row.answer },
    label: row.label,
    rationale: RATIONALE[row.kind],
    split,
  };
}

/** Passes, and the two ways to fail in equal parts, so that easy "completely different" cases do not carry the failures. */
function quotas(perLabel: number): Record<string, number> {
  return {
    [inStratum('pass', 'equivalent')]: perLabel,
    [inStratum('fail', 'different')]: Math.ceil(perLabel / 2),
    [inStratum('fail', 'removes')]: Math.floor(perLabel / 2),
  };
}

const PER_LABEL: Readonly<Record<Split, number>> = { development: 20, holdout: 100 };

export function answerEquivalenceFixture(
  parsed: AnswerEquivalenceParsed,
  rubric: string,
  rerun?: Rerun<Readonly<Record<Split, number>>>,
): FixtureSpec {
  const perLabel = rerun?.perLabel ?? PER_LABEL;
  const mapping = rerun?.mapping ?? MAPPING;
  const rows = parsed.rows.filter((row) => !rerun?.earlier?.groups.has(row.qid));
  const candidates: Stratified<AnswerEquivalenceRow>[] = rows.map((row) => ({
    id: row.id,
    group: row.qid,
    label: inStratum(row.label ? 'pass' : 'fail', row.kind),
    stratum: NO_STRATUM,
    split: row.source,
    value: row,
  }));
  const picked = selectBalanced(
    { dataset: ANSWER_EQUIVALENCE.id, recipe: RECIPE, seed: SEED },
    candidates,
    {
      perLabel: { development: quotas(perLabel.development), holdout: quotas(perLabel.holdout) },
      capPerGroupAndLabel: 1,
    },
  );
  return {
    recipe: RECIPE,
    rubric,
    mapping,
    rules: {
      ...earlierRule(rerun?.earlier),
      redistribution:
        'committed: Apache-2.0 covers the ratings; the SQuAD text is CC BY-SA 4.0 and the notice credits it',
      language: 'English benchmark',
      files: ANSWER_EQUIVALENCE_FILES,
      label:
        'equivalent (question 1 no, question 2 yes) passes; completely different (1 yes) or removes important information (1 no, 3 yes) fails',
      pair: 'qid, gold_index, reference and candidate; every rating of a pair is read',
      dropped: parsed.dropped,
      group: 'qid',
      cap: 'one item per group and label with its reason',
      split:
        'ae_dev is development and ae_test is holdout: the source shares no document between them',
      strata:
        'the failing pairs have equal numbers of completely different and information removed',
      perLabel,
      perLabelAndReason: {
        development: quotas(perLabel.development),
        holdout: quotas(perLabel.holdout),
      },
      eligible: Object.fromEntries(
        (['development', 'holdout'] as const).map((source) => [
          source,
          Object.fromEntries(
            (['equivalent', 'different', 'removes'] as const).map((kind) => [
              kind,
              rows.filter((row) => row.source === source && row.kind === kind).length,
            ]),
          ),
        ]),
      ),
      limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => answerEquivalenceCase(value, split, mapping)),
    ),
  };
}

/** Both files of the pinned repository, as the pairs with one clear label. */
export async function answerEquivalenceParsed(
  context: BuildContext,
): Promise<AnswerEquivalenceParsed> {
  const read = async (source: Split) => {
    const { path, sha256: digest } = ANSWER_EQUIVALENCE_FILES[source];
    const { file } = await context.download(ANSWER_EQUIVALENCE, path, digest);
    // The SQuAD text is in the same file: the manifest lists it under its license too.
    await context.download(ANSWER_EQUIVALENCE_TEXT, path, digest);
    return readFile(file, 'utf8');
  };
  const files = { development: await read('development'), holdout: await read('holdout') };
  return answerEquivalenceRows(files);
}

export const answerEquivalenceConverter: Converter = {
  name: 'answer-equivalence',
  datasets: [ANSWER_EQUIVALENCE, ANSWER_EQUIVALENCE_TEXT],
  async build(context): Promise<FixtureSpec[]> {
    return [
      answerEquivalenceFixture(await answerEquivalenceParsed(context), await shippedRubric(RECIPE)),
    ];
  },
};

if (import.meta.main) await runConverter(answerEquivalenceConverter, process.argv.slice(2));
