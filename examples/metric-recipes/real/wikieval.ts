// WikiEval (the RAGAs paper): 50 questions about Wikipedia pages from after 2022. Each has a good
// answer and a poor answer that is less relevant. The converter makes the `answer-relevance`
// fixture of it: the good answer passes and the poor answer fails.
//
// The contexts of WikiEval make no `context-relevance` fixture: its "ideal" context is a page
// excerpt that holds more than the question needs, so the metric fails it, and a ranking of two
// contexts is no absolute label.
//
// The dataset card states no license, so the set stays manifest-only: the converter rebuilds it in
// the folder that Git ignores.
//
// Run: node examples/metric-recipes/real/wikieval.ts [--cache DIR] [--check] [--rewrite-manifest]
import type { Metadata } from '@trialkit/core';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { readParquet } from './shared/parquet.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, SEED } from './shared/selection.ts';
import { NO_STRATUM } from './strata.ts';
import { recordOf, type Stratified, selectBalanced, shippedRubric, stringAt } from './support.ts';

const REVISION = 'eae95a2e59d0b20d656360d8e5201016aa870cc1';
const RECIPE = 'answer-relevance';
const MAPPING = 'wikieval-answer-relevance@1';

/** The dataset card has no `license` field and no license text. */
export const WIKIEVAL: Dataset = {
  id: 'wikieval',
  name: 'WikiEval',
  host: 'huggingface',
  repo: 'vibrantlabsai/WikiEval',
  revision: REVISION,
  license: 'NOASSERTION',
  licenseUrl: `https://huggingface.co/datasets/vibrantlabsai/WikiEval/blob/${REVISION}/README.md`,
  attribution:
    'WikiEval (Es, James, Espinosa-Anke and Schockaert, 2023, RAGAs): no license stated; answers were written about Wikipedia pages (CC BY-SA)',
};

/** The file, with the SHA-256 that Hugging Face lists for it. */
export const WIKIEVAL_FILE = {
  path: 'data/train-00000-of-00001-385c01e94624e9b7.parquet',
  sha256: 'f470d9ec417ff863bb1402ad1326e73c0d9ee8d8d0eded5eb26b91564ac40ad9',
} as const;

export interface WikievalRow {
  /** The Wikipedia page: unique, and the group of the cases. */
  readonly source: string;
  readonly question: string;
  readonly answer: string;
  readonly poorAnswer: string;
}

/** `Question: text` is `text`. A text without the prefix stays as it is. */
const without = (prefix: string, text: string) =>
  (text.startsWith(prefix) ? text.slice(prefix.length) : text).trim();

/** The rows of the file, as `readParquet` gives them. */
export function wikievalRows(table: readonly Record<string, unknown>[]): WikievalRow[] {
  const rows = table.map((raw, index) => {
    const where = `WikiEval row ${index + 1}`;
    const row = recordOf(raw, where);
    return {
      source: stringAt(row, 'source', where).trim(),
      question: without('Question:', stringAt(row, 'question', where)),
      answer: without('Answer:', stringAt(row, 'answer', where)),
      poorAnswer: without('Answer:', stringAt(row, 'poor_answer', where)),
    };
  });
  const sources = new Set(rows.map(({ source }) => source));
  if (sources.size !== rows.length || sources.has('')) {
    throw new TypeError('WikiEval: each row needs a different, nonblank source');
  }
  return rows;
}

/** One item of a row: the good answer (`pass`) or the poor answer (`fail`). */
interface Variant {
  readonly row: WikievalRow;
  readonly pass: boolean;
}

const idOf = ({ row, pass }: Variant) => `wikieval-answer-${row.source}-${pass ? 'good' : 'bad'}`;

/** The good answer passes and the poor answer fails. Group: the page. */
export function answerCandidates(rows: readonly WikievalRow[]): Stratified<Variant>[] {
  return rows.flatMap((row) =>
    [true, false]
      .filter((pass) => evidenceFits([row.question, pass ? row.answer : row.poorAnswer]))
      .map((pass) => ({
        id: idOf({ row, pass }),
        group: row.source,
        label: pass ? 'pass' : 'fail',
        stratum: NO_STRATUM,
        value: { row, pass },
      })),
  );
}

/** The case of a variant for the `answer-relevance` fixture. */
export function answerCase(variant: Variant, split: Split): RecipeCase {
  const { row, pass } = variant;
  const metadata: Metadata = provenance(WIKIEVAL, {
    group: row.source,
    mapping: MAPPING,
    sourceId: row.source,
    datasetSplit: 'train',
    field: pass ? 'answer' : 'poor_answer',
  });
  return {
    evalCase: {
      id: idOf(variant),
      input: { question: row.question },
      tags: [WIKIEVAL.id, pass ? 'pass' : 'fail'],
      metadata,
    },
    output: { answer: pass ? row.answer : row.poorAnswer },
    label: pass,
    rationale: pass
      ? 'The good answer of WikiEval addresses the question.'
      : 'The poor answer of WikiEval has poor relevancy: it does not give what the question asks for.',
    split,
  };
}

/** Cases of each label and split: the 80 and 20 of the plan over the two labels. */
const PER_LABEL = {
  development: { pass: 10, fail: 10 },
  holdout: { pass: 40, fail: 40 },
};

export const wikievalConverter: Converter = {
  name: 'wikieval',
  datasets: [WIKIEVAL],
  async build(context): Promise<FixtureSpec[]> {
    const { file } = await context.download(WIKIEVAL, WIKIEVAL_FILE.path, WIKIEVAL_FILE.sha256);
    const rows = wikievalRows(await readParquet(file));
    const picked = selectBalanced(
      { dataset: WIKIEVAL.id, recipe: RECIPE, seed: SEED },
      answerCandidates(rows),
      { perLabel: PER_LABEL },
    );
    return [
      {
        recipe: RECIPE,
        rubric: await shippedRubric(RECIPE),
        mapping: MAPPING,
        rules: {
          redistribution: 'manifest-only: the dataset card states no license',
          file: WIKIEVAL_FILE.path,
          label: 'the good answer passes and the poor answer fails',
          texts: 'the question and the answer, without the "Question:" and "Answer:" prefixes',
          group: 'page',
          cap: 'none: each page gives one item of each label',
          perLabel: PER_LABEL,
          limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
        },
        cases: (['development', 'holdout'] as const).flatMap((split) =>
          picked[split].map(({ value }) => answerCase(value, split)),
        ),
      },
    ];
  },
};

if (import.meta.main) await runConverter(wikievalConverter, process.argv.slice(2));
