// HAGRID (miracl/hagrid): questions, relevant Wikipedia passages ("quotes") and GPT-3.5 answers
// that cite them as [N], which four annotators judged attributable or not. The converter makes the
// `citation-grounding` fixture. The set is committed as a sample: the dataset card says
// `license: apache-2.0` (and github.com/project-miracl/hagrid says "licensed under the Apache 2
// license"), and the quotes are Wikipedia text under CC BY-SA 3.0 (the English dump of 1 February
// 2019 that MIRACL uses), which `HAGRID_QUOTES` credits in the notice.
//
// A blind read of 30 cases (a manual audit that is not in the repository) found answers that no
// strict reading of the citations can judge as the annotators labeled them: `unjudgeable` drops them
// and the manifest counts them. The set stays loose all the same: annotator leniency caps a strict
// judge near 0.75. `metadata.repeatsSentence` marks an answer that says one sentence twice: 16 of
// the 90 failures and 1 of the 90 passes of the sample.
//
// Run: node examples/metric-recipes/real/hagrid.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import type { Metadata } from '@evalmany/core';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { BuildContext, Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import type { Rerun } from './shared/earlier.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, SEED } from './shared/selection.ts';
import {
  arrayAt,
  clip,
  jsonLines,
  numberAt,
  recordOf,
  type Stratified,
  selectBalanced,
  shippedRubric,
  stringAt,
} from './support.ts';

const REVISION = 'b2a085913606be3c4f2f1a8bff1810e38bade8fa';
const RECIPE = 'citation-grounding';
const MAPPING = 'hagrid-citation-grounding@2';

export const HAGRID: Dataset = {
  id: 'hagrid',
  name: 'HAGRID',
  host: 'huggingface',
  repo: 'miracl/hagrid',
  revision: REVISION,
  license: 'Apache-2.0',
  licenseUrl: `https://huggingface.co/datasets/miracl/hagrid/blob/${REVISION}/README.md`,
  attribution:
    'HAGRID (Kamalloo et al., 2023; Apache-2.0); quotes: Wikipedia contributors via MIRACL (CC BY-SA 3.0)',
};

/** The quotes are English Wikipedia text: the notice credits it next to the answers and labels. */
export const HAGRID_QUOTES: Dataset = {
  id: 'hagrid-quotes',
  name: 'English Wikipedia passages in HAGRID (MIRACL corpus, dump of 1 February 2019)',
  host: 'huggingface',
  repo: 'miracl/hagrid',
  revision: REVISION,
  license: 'CC-BY-SA-3.0',
  licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/',
  attribution:
    'Wikipedia contributors (English Wikipedia, https://en.wikipedia.org), through MIRACL (https://huggingface.co/datasets/miracl/miracl-corpus); the docid of each quote is in metadata.quoteDocIds',
};

/** The files that the converter reads, with the SHA-256 that Hugging Face lists for them. */
const FILES = {
  development: {
    path: 'hagrid-v1.0-en/train.jsonl',
    sha256: '5bc48867fe4c11d3d9f0c290c22765fe0a67d0b7184dedcc758479f891f4f9c7',
    name: 'train',
  },
  holdout: {
    path: 'hagrid-v1.0-en/dev.jsonl',
    sha256: 'b4ab48abe3447570c03005e50003339a631ecdb8709189afbbd31c4355fc7caf',
    name: 'dev',
  },
} as const;

/** Cases of each label and split: 150 and 30 are the halves of the 300 and 60 that the plan gives the recipe. */
const PER_LABEL = {
  development: { pass: 15, fail: 15 },
  holdout: { pass: 75, fail: 75 },
};

// --- Citations ---------------------------------------------------------------------------------

export type Rewritten =
  | { readonly text: string; readonly changed: boolean }
  | { readonly skip: 'outOfRange' | 'unsupported' };

/**
 * The answer as the metric reads it. The metric fails `[1,2]` as unsupported syntax, so a list
 * `[1, 2]` becomes `[1][2]`. An answer with a number outside 1 to `quotes`, or with any other
 * square bracket (`[1-3]`, `[1 and 2]`, `[Online]`, `[Context 1]`), has a verdict that no judge
 * could match with the human label, so it is skipped.
 */
export function rewriteCitations(answer: string, quotes: number): Rewritten {
  const text = answer.replace(/\[(\d+(?:\s*,\s*\d+)+)\]/g, (_, list: string) =>
    list
      .split(/\s*,\s*/)
      .map((number) => `[${number}]`)
      .join(''),
  );
  const numbers = [...text.matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1]));
  if (/[[\]]/.test(text.replace(/\[\d+\]/g, ''))) return { skip: 'unsupported' };
  if (numbers.some((number) => number < 1 || number > quotes)) return { skip: 'outOfRange' };
  return { text, changed: text !== answer };
}

// --- Rows --------------------------------------------------------------------------------------

interface Sentence {
  readonly text: string;
  readonly attributable: number | null;
}

export interface Row {
  readonly queryId: number;
  readonly query: string;
  readonly answerIndex: number;
  readonly answerType: string;
  readonly informative: boolean;
  readonly answer: string;
  readonly quotes: readonly string[];
  readonly docIds: readonly string[];
  readonly sentences: readonly Sentence[];
  readonly label: boolean;
  readonly datasetSplit: string;
  readonly changed: boolean;
  /** The answer says one sentence twice. */
  readonly repeatsSentence: boolean;
}

/** What a file drops, by reason, for the manifest. */
export interface Dropped {
  unlabeled: number;
  outOfRange: number;
  unsupported: number;
  uncitedChunk: number;
  lateMarker: number;
  truncated: number;
  tooLong: number;
}

/** What a file gave: the labeled answers as rows, and what was dropped. */
export interface Parsed {
  readonly rows: Row[];
  readonly dropped: Dropped;
}

function labelOf(value: unknown, where: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== 0 && value !== 1) {
    throw new TypeError(`${where}.attributable must be 0, 1 or null, got ${String(value)}`);
  }
  return value === 1;
}

function sentencesOf(answer: Record<string, unknown>, where: string): Sentence[] {
  return arrayAt(answer, 'sentences', where).map((value, index) => {
    const sentence = recordOf(value, `${where}.sentences[${index}]`);
    const mark = sentence['attributable'];
    return {
      text: stringAt(sentence, 'text', `${where}.sentences[${index}]`),
      attributable: typeof mark === 'number' ? mark : null,
    };
  });
}

/**
 * Why a strict reading of the citations cannot judge an answer as the annotators labeled it, or
 * undefined. HAGRID splits an answer into chunks that end at a citation marker, and an answer is
 * attributable when all its chunks are.
 *
 * - `uncitedChunk`: a chunk without a marker cannot be attributable in HAGRID, but the metric lets
 *   a supported claim stand without a citation. This also catches an answer that is cut off.
 * - `lateMarker`: a marker after the full stop of its sentence and before the next sentence
 *   (`... office. [2] Some argue ...`) ends the chunk of the sentence before it, and a reader takes
 *   it for the start of the next. The marker is not moved: which sentence the model meant it for is
 *   not known, so the answer is dropped.
 * - `truncated`: the answer does not end with sentence-final punctuation or a marker.
 */
export function unjudgeable(
  answer: string,
  chunks: readonly string[],
): 'uncitedChunk' | 'lateMarker' | 'truncated' | undefined {
  if (chunks.some((chunk) => !/\[\d/.test(chunk))) return 'uncitedChunk';
  if (/[.!?]\s+(?:\[\d+\])+\s+\p{Lu}/u.test(answer)) return 'lateMarker';
  if (!/[.!?\]]["'\u201d\u2019)]*$/u.test(answer.trimEnd())) return 'truncated';
  return undefined;
}

/** The text of a sentence for a comparison: no markers, one space between words, lower case. */
const normalized = (sentence: string) =>
  sentence
    .replace(/\[\d+\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/**
 * True when the answer says one sentence twice, whatever the markers: a degenerate answer that is
 * an easy fail, because the second citation does not support the sentence. A sentence of 20
 * characters or fewer is not compared. The flag changes no label and no selection: a report uses
 * it to break these answers out.
 */
export function repeatsSentence(answer: string): boolean {
  const sentences = answer
    .split(/(?<=[.!?\]])\s+(?=[\p{Lu}[])/u)
    .map(normalized)
    .filter((sentence) => sentence.length > 20);
  return new Set(sentences).size < sentences.length;
}

/** What one answer becomes: a row, or the reason that it is dropped. */
function rowOf(
  query: Record<string, unknown>,
  quotes: readonly Record<string, unknown>[],
  answerIndex: number,
  where: string,
  datasetSplit: string,
): Row | keyof Dropped {
  const place = `${where}.answers[${answerIndex}]`;
  const answer = recordOf(arrayAt(query, 'answers', where)[answerIndex], place);
  const label = labelOf(answer['attributable'], place);
  if (label === undefined) return 'unlabeled';
  const at = (position: number) => `${where}.quotes[${position}]`;
  const texts = quotes.map((quote, position) => stringAt(quote, 'text', at(position)));
  const rewritten = rewriteCitations(stringAt(answer, 'answer', place), texts.length);
  if ('skip' in rewritten) return rewritten.skip;
  const sentences = sentencesOf(answer, place);
  const unjudged = unjudgeable(
    rewritten.text,
    sentences.map(({ text }) => text),
  );
  if (unjudged !== undefined) return unjudged;
  const question = stringAt(query, 'query', where);
  if (!evidenceFits([...texts, question, rewritten.text])) return 'tooLong';
  return {
    queryId: numberAt(query, 'query_id', where),
    query: question,
    answerIndex,
    answerType: stringAt(answer, 'answer_type', place),
    informative: answer['informative'] === 1,
    answer: rewritten.text,
    quotes: texts,
    docIds: quotes.map((quote, position) => stringAt(quote, 'docid', at(position))),
    sentences,
    label,
    datasetSplit,
    changed: rewritten.changed,
    repeatsSentence: repeatsSentence(rewritten.text),
  };
}

/** The labeled answers of one file as rows, and what was dropped. */
export function rowsOf(text: string, datasetSplit: string): Parsed {
  const dropped: Dropped = {
    unlabeled: 0,
    outOfRange: 0,
    unsupported: 0,
    uncitedChunk: 0,
    lateMarker: 0,
    truncated: 0,
    tooLong: 0,
  };
  const rows: Row[] = [];
  for (const [index, value] of jsonLines(text, `${datasetSplit}.jsonl`).entries()) {
    const where = `${datasetSplit}.jsonl row ${index + 1}`;
    const query = recordOf(value, where);
    const quotes = arrayAt(query, 'quotes', where).map((quote, position) =>
      recordOf(quote, `${where}.quotes[${position}]`),
    );
    for (const answerIndex of arrayAt(query, 'answers', where).keys()) {
      const made = rowOf(query, quotes, answerIndex, where, datasetSplit);
      if (typeof made === 'string') dropped[made] += 1;
      else rows.push(made);
    }
  }
  return { rows, dropped };
}

function rationaleOf({ label, sentences }: Row): string {
  if (label) {
    const all = sentences.length === 1 ? 'the sentence' : `all ${sentences.length} sentences`;
    return `The annotators marked ${all} attributable: each is fully supported by a quote that it cites.`;
  }
  const bad = sentences
    .map((sentence, index) => ({ sentence, number: index + 1 }))
    .filter(({ sentence }) => sentence.attributable === 0);
  const marked = 'The annotators marked the answer not attributable';
  if (bad.length === 0) return `${marked}.`;
  const shown = bad
    .slice(0, 2)
    .map(({ sentence, number }) => `${number} ("${clip(sentence.text, 140)}")`);
  const more = bad.length > 2 ? ` and ${bad.length - 2} more` : '';
  return `${marked}. Not fully supported by a cited quote: sentence ${shown.join(', ')}${more}.`;
}

function caseOf(row: Row, split: Split, mapping: string): RecipeCase {
  const metadata: Metadata = provenance(HAGRID, {
    group: String(row.queryId),
    mapping,
    datasetSplit: row.datasetSplit,
    queryId: row.queryId,
    answerIndex: row.answerIndex,
    answerType: row.answerType,
    informative: row.informative,
    citationsRewritten: row.changed,
    repeatsSentence: row.repeatsSentence,
    quoteDocIds: row.docIds.join(','),
  });
  return {
    evalCase: {
      id: `hagrid-${row.queryId}-${row.answerIndex}`,
      input: { question: row.query },
      tags: ['hagrid', row.answerType],
      metadata,
    },
    output: { answer: row.answer, retrievedContexts: [...row.quotes] },
    label: row.label,
    rationale: rationaleOf(row),
    split,
  };
}

// --- The converter -----------------------------------------------------------------------------

function candidates(rows: readonly Row[], split: Split): Stratified<Row>[] {
  return rows.map((row) => ({
    id: `hagrid-${row.queryId}-${row.answerIndex}`,
    group: String(row.queryId),
    label: row.label ? 'pass' : 'fail',
    stratum: row.answerType,
    split,
    value: row,
  }));
}

/** The `citation-grounding` fixture from the rows of the two files. */
export function specOf(
  train: Parsed,
  dev: Parsed,
  rubric: string,
  rerun: Rerun<typeof PER_LABEL> = { mapping: MAPPING, perLabel: PER_LABEL },
): FixtureSpec {
  const { perLabel } = rerun;
  const picked = selectBalanced(
    { dataset: HAGRID.id, recipe: RECIPE, seed: SEED },
    [...candidates(train.rows, 'development'), ...candidates(dev.rows, 'holdout')],
    { perLabel },
  );
  return {
    recipe: RECIPE,
    rubric,
    mapping: rerun.mapping,
    rules: {
      redistribution:
        'committed: Apache-2.0 answers and labels; the quotes are Wikipedia text, CC BY-SA 3.0, credited in the notice',
      splits: { development: 'train.jsonl', holdout: 'dev.jsonl' },
      label: 'attributable 1 passes and 0 fails; an answer without a label is dropped',
      citations:
        'a list [a, b] becomes [a][b]; an answer is dropped when it has a number outside 1 to the number of quotes or another square bracket (unsupported), a chunk of HAGRID without a marker (uncitedChunk: also a cut-off answer), a marker after the full stop of its sentence and before the next sentence (lateMarker: dropped, not moved, because the sentence it was meant for is not known), or no sentence-final punctuation or marker at the end (truncated)',
      limits: { caseBytes: MAX_EVIDENCE_BYTES },
      group: 'query_id',
      cap: 'none',
      strata: 'answer_type',
      repeatsSentence:
        'metadata.repeatsSentence is true on an answer that says one sentence twice, whatever the markers (an easy fail: the second citation does not support the sentence): report those answers apart; the flag changes no label and no selection',
      perLabel,
      dropped: { development: train.dropped, holdout: dev.dropped },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => caseOf(value, split, rerun.mapping)),
    ),
  };
}

/** Both files of the pinned repository, as the labeled answers of `train` and `dev`. */
export async function hagridParsed(context: BuildContext): Promise<{ train: Parsed; dev: Parsed }> {
  const read = async (split: Split) => {
    const { path, sha256, name } = FILES[split];
    const { file } = await context.download(HAGRID, path, sha256);
    // The quotes are in the same file: the manifest lists it under their license too.
    await context.download(HAGRID_QUOTES, path, sha256);
    return rowsOf(await readFile(file, 'utf8'), name);
  };
  return { train: await read('development'), dev: await read('holdout') };
}

export const hagridConverter: Converter = {
  name: 'hagrid',
  datasets: [HAGRID, HAGRID_QUOTES],
  async build(context): Promise<FixtureSpec[]> {
    const { train, dev } = await hagridParsed(context);
    return [specOf(train, dev, await shippedRubric(RECIPE))];
  },
};

if (import.meta.main) await runConverter(hagridConverter, process.argv.slice(2));
