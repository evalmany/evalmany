// FRANK (artidoro/frank): summaries of 9 models on CNN/Daily Mail and BBC (XSum) articles, with the
// share of sentences that three annotators found free of factual errors (`Factuality`) and the
// error types that they marked. The converter makes a `faithfulness` fixture as a cross-check of the
// RAGTruth one.
//
// A summary passes when its Factuality is 1.0. It fails when the annotators marked a content error:
// a relation (predicate), entity, circumstance or out-of-article error. A summary whose only errors
// are grammar, coreference or discourse-link errors has a faithful content, so it is left out, not
// relabeled. A summary that holds the token `UNK` (a word that the model could not write) is left
// out too: it was always a fail in a manual audit that is not in the repository, so the token would
// predict the label.
//
// An article that a provider refuses to read is excluded for every model, so that all models judge
// the same cases. `EXCLUDED` names it with the reason, and the manifest lists it in
// `rules.excluded`. The next case by rank takes the place of each case that the article would
// have given.
//
// The set is manifest-only. The repository is MIT (github.com/artidoro/frank/blob/<revision>/
// LICENSE), but it ships the article text of CNN/Daily Mail and the BBC, and states no terms for it.
//
// Run: node examples/metric-recipes/real/frank.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import { describeValue } from '@evalmany/core/util';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, SEED } from './shared/selection.ts';
import {
  numberAt,
  recordOf,
  type Stratified,
  selectBalanced,
  shippedRubric,
  stringAt,
} from './support.ts';

const REVISION = '80a88fb12cc0bfc17ff6ee2c5ebb0c4f4dd8a5f4';
const RECIPE = 'faithfulness';
const MAPPING = 'frank-faithfulness@3';
const REQUEST = 'Summarize the article.';

/**
 * Articles that no model judges, each with its reason. An article is excluded for every model, so
 * that all models judge the same cases; the list is explicit and short, and an article joins it
 * only when a provider refuses it. The manifest has the list in `rules.excluded`.
 */
export const EXCLUDED: Readonly<Record<string, string>> = {
  '1d448f2090c737fbe32242eb26b57acf3ba8c08b':
    'refused by provider moderation on Anthropic, 2026-11-19',
};

export const FRANK: Dataset = {
  id: 'frank',
  name: 'FRANK',
  host: 'github',
  repo: 'artidoro/frank',
  revision: REVISION,
  license: 'MIT AND LicenseRef-third-party-text',
  licenseUrl: `https://github.com/artidoro/frank/blob/${REVISION}/LICENSE`,
  attribution:
    'FRANK (Pagnoni et al., 2021; MIT). The articles are third-party: CNN/Daily Mail and BBC',
};

const FILES = {
  benchmark: {
    path: 'data/benchmark_data.json',
    sha256: '37b2871cf526cf7726f7cedf017f7abee0e826e709a91501ebbd7f9f644cdc05',
  },
  annotations: {
    path: 'data/human_annotations.json',
    sha256: '7be2dfd49ad2f2582ab28578cce1dbf256fd46415a0f902a472421bca6fe31d2',
  },
} as const;

/** A cross-check, so smaller than the recipes of the plan: 100 holdout cases and 20 development cases. */
const PER_LABEL = {
  development: { pass: 10, fail: 10 },
  holdout: { pass: 50, fail: 50 },
};

/** The error types of FRANK that change the content of a summary. A value below 1.0 is the share of sentences without it. */
const CONTENT_ERRORS: Readonly<Record<string, string>> = {
  RelE: 'relation',
  EntE: 'entity',
  CircE: 'circumstance',
  OutE: 'out of article',
};
/** The other types: a faithful summary can have them. */
const FORM_ERRORS: Readonly<Record<string, string>> = {
  GramE: 'grammar',
  CorefE: 'coreference',
  LinkE: 'discourse link',
  Other: 'other',
};

export interface Row {
  readonly article: string;
  readonly summary: string;
  readonly hash: string;
  readonly model: string;
  readonly domain: string;
  readonly datasetSplit: 'valid' | 'test';
  readonly factuality: number;
  /** The content errors that the annotators marked, by name. */
  readonly errors: readonly string[];
  readonly label: 'pass' | 'fail';
}

export interface Counts {
  /** The summaries of the benchmark. */
  summaries: number;
  /** The summaries of an article of `EXCLUDED`. */
  excluded: number;
  unk: number;
  /** Factuality below 1.0 with no content error. */
  ambiguous: number;
  tooLong: number;
  kept: number;
}

const keyOf = (hash: string, model: string) => `${hash}\u0000${model}`;

function parse(text: string, where: string): unknown[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new SyntaxError(`${where} is no JSON`, { cause: error });
  }
  if (!Array.isArray(value)) {
    throw new TypeError(`${where} must be an array, got ${describeValue(value)}`);
  }
  return value;
}

/** The names of the error types of `types` that a row marks (a value below 1.0). */
const marked = (note: Record<string, unknown>, types: Readonly<Record<string, string>>) =>
  Object.entries(types)
    .filter(([key]) => typeof note[key] === 'number' && note[key] < 1)
    .map(([, name]) => name);

/** Why a summary is left out before it gets a label, or undefined. */
function leftOut(hash: string, summary: string, factuality: number, content: readonly string[]) {
  if (Object.hasOwn(EXCLUDED, hash)) return 'excluded';
  if (/\bUNK\b/.test(summary)) return 'unk';
  if (factuality < 1 && content.length === 0) return 'ambiguous';
  return undefined;
}

/** A summary with its annotation as a row, or undefined when it is left out (and counted). */
function rowOf(
  value: unknown,
  where: string,
  annotated: ReadonlyMap<string, Record<string, unknown>>,
  counts: Counts,
): Row | undefined {
  const row = recordOf(value, where);
  const hash = stringAt(row, 'hash', where);
  const model = stringAt(row, 'model_name', where);
  const note = annotated.get(keyOf(hash, model));
  if (note === undefined) {
    throw new TypeError(`${where} (${hash}, ${model}) is in no row of human_annotations.json`);
  }
  const split = stringAt(row, 'split', where);
  if (split !== 'valid' && split !== 'test') {
    throw new TypeError(`${where}.split must be valid or test, got ${describeValue(split)}`);
  }
  const place = `human_annotations.json (${hash}, ${model})`;
  if (stringAt(note, 'split', place) !== split) {
    throw new TypeError(`${where} and its annotation name different splits`);
  }
  const article = stringAt(row, 'article', where);
  const summary = stringAt(row, 'summary', where);
  const factuality = numberAt(note, 'Factuality', place);
  if (factuality < 0 || factuality > 1) {
    throw new RangeError(`${place}.Factuality must be from 0 to 1, got ${factuality}`);
  }
  counts.summaries += 1;
  const content = marked(note, CONTENT_ERRORS);
  const left = leftOut(hash, summary, factuality, content);
  if (left !== undefined) {
    counts[left] += 1;
    return undefined;
  }
  if (!evidenceFits([article, REQUEST, summary])) {
    counts.tooLong += 1;
    return undefined;
  }
  counts.kept += 1;
  return {
    article,
    summary,
    hash,
    model,
    domain: stringAt(note, 'dataset', place),
    datasetSplit: split,
    factuality,
    errors: [...content, ...marked(note, FORM_ERRORS)],
    label: factuality === 1 ? 'pass' : 'fail',
  };
}

/** Joins the summaries with their annotations on the article and the model. */
export function rowsOf(benchmark: string, annotations: string): { rows: Row[]; counts: Counts } {
  const annotated = new Map<string, Record<string, unknown>>();
  for (const [index, value] of parse(annotations, 'human_annotations.json').entries()) {
    const where = `human_annotations.json[${index}]`;
    const row = recordOf(value, where);
    annotated.set(keyOf(stringAt(row, 'hash', where), stringAt(row, 'model_name', where)), row);
  }
  const counts: Counts = { summaries: 0, excluded: 0, unk: 0, ambiguous: 0, tooLong: 0, kept: 0 };
  const rows: Row[] = [];
  for (const [index, value] of parse(benchmark, 'benchmark_data.json').entries()) {
    const made = rowOf(value, `benchmark_data.json[${index}]`, annotated, counts);
    if (made !== undefined) rows.push(made);
  }
  return { rows, counts };
}

function rationaleOf(row: Row): string {
  if (row.factuality === 1) return 'Factuality 1.0: all sentences are free of factual errors.';
  const share = `${Math.round(row.factuality * 100)}% of the sentences are free of factual errors`;
  const types = row.errors.length > 0 ? `; error types: ${row.errors.join(', ')}` : '';
  return `Factuality ${row.factuality.toFixed(2)}: ${share}${types}.`;
}

const idOf = (row: Row) => `frank-${row.hash}-${row.model}`;

function caseOf(row: Row, split: Split): RecipeCase {
  return {
    evalCase: {
      id: idOf(row),
      input: { question: REQUEST },
      tags: ['frank', row.domain],
      metadata: provenance(FRANK, {
        group: row.hash,
        mapping: MAPPING,
        datasetSplit: row.datasetSplit,
        model: row.model,
        domain: row.domain,
        factuality: row.factuality,
      }),
    },
    output: { answer: row.summary, retrievedContexts: [row.article] },
    label: row.label === 'pass',
    rationale: rationaleOf(row),
    split,
  };
}

/** The `faithfulness` fixture from the rows of the two files. */
export function specOf(rows: readonly Row[], counts: Counts, rubric: string): FixtureSpec {
  const items: Stratified<Row>[] = rows.map((row) => ({
    id: idOf(row),
    group: row.hash,
    label: row.label,
    stratum: row.domain,
    split: row.datasetSplit === 'valid' ? 'development' : 'holdout',
    value: row,
  }));
  const picked = selectBalanced({ dataset: FRANK.id, recipe: RECIPE, seed: SEED }, items, {
    perLabel: PER_LABEL,
    capPerGroup: 1,
  });
  return {
    recipe: RECIPE,
    rubric,
    mapping: MAPPING,
    rules: {
      redistribution:
        'manifest-only: MIT covers the annotations; the articles come from CNN/Daily Mail and the BBC, with no stated terms',
      join: 'benchmark_data.json and human_annotations.json on hash and model_name',
      label:
        'Factuality 1.0 passes; a summary with a relation, entity, circumstance or out-of-article error fails; a summary whose errors are grammar, coreference, discourse-link or other only is left out (ambiguous, not relabeled); a summary with the token UNK is left out',
      counts: { ...counts },
      excluded: Object.entries(EXCLUDED).map(([article, reason]) => ({ article, reason })),
      splits: { development: 'valid', holdout: 'test' },
      group: 'hash (the article)',
      capPerGroup: 1,
      strata: 'dataset (cnndm, bbc); the labels of a split take the same mix of domains',
      limits: { caseBytes: MAX_EVIDENCE_BYTES },
      perLabel: PER_LABEL,
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => caseOf(value, split)),
    ),
  };
}

export const frankConverter: Converter = {
  name: 'frank',
  datasets: [FRANK],
  async build(context): Promise<FixtureSpec[]> {
    const benchmark = await context.download(FRANK, FILES.benchmark.path, FILES.benchmark.sha256);
    const annotations = await context.download(
      FRANK,
      FILES.annotations.path,
      FILES.annotations.sha256,
    );
    const { rows, counts } = rowsOf(
      await readFile(benchmark.file, 'utf8'),
      await readFile(annotations.file, 'utf8'),
    );
    return [specOf(rows, counts, await shippedRubric(RECIPE))];
  },
};

if (import.meta.main) await runConverter(frankConverter, process.argv.slice(2));
