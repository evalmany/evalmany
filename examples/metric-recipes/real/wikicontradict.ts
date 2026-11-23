// WikiContradict (IBM Research): a person found two statements of a Wikipedia page that contradict
// each other and wrote a question that they answer differently. The two statements are the sources
// of a case, and its label is `conflicting`, the third class of the `context-sufficiency` fixture
// that `sufficiency.ts` builds. A question whose two passages are the same text (60 of the 253)
// gives no case: such a page contradicts itself, which often takes knowledge from outside the text.
import type { Metadata } from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';
import type { RecipeCase, Split } from '../recipes.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { evidenceFits } from './shared/selection.ts';
import { inStratum, NO_STRATUM } from './strata.ts';
import { clip, type Stratified } from './support.ts';

const REVISION = 'c20e361f985ed480a659b35d98b49f2311fcd174';

/** The dataset card says `license: mit`, and so does the GitHub repository of the authors. */
export const WIKICONTRADICT: Dataset = {
  id: 'wikicontradict',
  name: 'WikiContradict',
  host: 'huggingface',
  repo: 'ibm-research/Wikipedia_contradict_benchmark',
  revision: REVISION,
  license: 'MIT',
  licenseUrl: `https://huggingface.co/datasets/ibm-research/Wikipedia_contradict_benchmark/blob/${REVISION}/README.md`,
  attribution:
    'WikiContradict (Hou et al., IBM Research, 2024; MIT); passages: Wikipedia contributors (CC BY-SA)',
};

/**
 * The passages of WikiContradict are Wikipedia text, which keeps its own license. The entry points
 * at the same file as `WIKICONTRADICT`, so the manifest lists the file that holds the text under both.
 */
export const WIKICONTRADICT_PASSAGES: Dataset = {
  id: 'wikicontradict-passages',
  name: 'English Wikipedia passages in WikiContradict',
  host: 'huggingface',
  repo: 'ibm-research/Wikipedia_contradict_benchmark',
  revision: REVISION,
  license: 'CC-BY-SA-4.0',
  licenseUrl: 'https://en.wikipedia.org/wiki/Wikipedia:Copyrights',
  attribution:
    'Wikipedia contributors (https://en.wikipedia.org), CC BY-SA 4.0 and GFDL, and CC BY-SA 3.0 for older revisions; the page of each passage is in metadata.article',
};

/**
 * The CSV file with the SHA-256 that its bytes have. The repository holds the same file twice, at
 * the top and in `WikiContradict/`, which is why a table viewer lists each question twice.
 */
export const WIKICONTRADICT_FILE = {
  path: 'WikiContradict_dataset_v1_rag_qa.csv',
  sha256: 'cef10054f8aad3e36bca95a0873c2cbb0de8ab4d7b716cadacc5da7aa179ff2b',
} as const;

const COLUMNS = [
  'question_ID',
  'question',
  'context1',
  'context2',
  'answer1',
  'answer2',
  'contradictType',
  'samepassage',
  'WikipediaArticleTitle',
  'url',
] as const;

/**
 * The rows of a CSV text (RFC 4180): a quoted field keeps commas, line breaks and doubled quotes.
 * A byte order mark at the start is dropped, and a quote outside the rule is an error.
 */
export function parseCsv(text: string): string[][] {
  const token = /("(?:[^"]|"")*"|[^",\r\n]*)(,|\r\n|\n|\r|$)/gy;
  const source = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let position = 0;
  while (position < source.length) {
    token.lastIndex = position;
    const match = token.exec(source);
    if (match === null) throw new SyntaxError(`CSV is malformed at character ${position}`);
    const [whole, field = '', end = ''] = match;
    row.push(field.startsWith('"') ? field.slice(1, -1).replaceAll('""', '"') : field);
    position += whole.length;
    if (end !== ',') {
      rows.push(row);
      row = [];
    }
  }
  // A text that ends with a comma ends with an empty field.
  if (row.length > 0) rows.push([...row, '']);
  return rows;
}

export interface ContradictRow {
  readonly id: string;
  readonly question: string;
  /** The two passages. One when both are the same text: the page contradicts itself, and no case is made of it. */
  readonly contexts: readonly string[];
  readonly answers: readonly [string, string];
  readonly kind: 'explicit' | 'implicit';
  /** The page: the group of the case. */
  readonly url: string;
  readonly article: string;
}

function kindOf(value: string, where: string): ContradictRow['kind'] {
  if (value === 'Explicit') return 'explicit';
  if (value === 'Implicit (reasoning required)') return 'implicit';
  throw new TypeError(
    `${where}: contradictType must be Explicit or Implicit, got ${describeValue(value)}`,
  );
}

/** One passage of the file (4 rows) keeps the Wikipedia maintenance tag `[contradictory]`: it would tell the judge the label. */
const untagged = (text: string) => text.replace(/ ?\[contradictory\]/g, '').trim();

/**
 * The questions whose `samepassage` is `Same` while their two passages differ as text: 164 and 165
 * differ by a doubled space, and 126 holds two different passages. The rule of this converter is the
 * text, so it keeps them as conflicts; 164 and 165 are in the holdout (the known converter defect of
 * the README). The next wave drops a question by the flag and removes this list. Until then a
 * rebuild stops when the flag and the text disagree on any other question.
 */
const SAME_BY_FLAG_ONLY: readonly string[] = ['126', '164', '165'];

/** The flag `samepassage` of the dataset and the text rule agree, except on `SAME_BY_FLAG_ONLY`. */
function checkSamePassage(row: ContradictRow, flag: string, where: string): void {
  const sameText = row.contexts.length === 1;
  const known = SAME_BY_FLAG_ONLY.includes(row.id);
  const agrees = known ? flag === 'Same' && !sameText : (flag === 'Same') === sameText;
  if (!agrees) {
    const texts = sameText ? 'the same text' : 'two texts';
    const listed = known ? ', and SAME_BY_FLAG_ONLY lists it' : '';
    throw new TypeError(
      `${where}: question ${row.id} has samepassage ${describeValue(flag)} and passages of ${texts}${listed}`,
    );
  }
}

/** The rows of the CSV file. A question that the file lists twice, with the same fields, counts once. */
export function contradictRows(text: string): ContradictRow[] {
  const [header = [], ...table] = parseCsv(text);
  const column = (name: (typeof COLUMNS)[number]) => {
    const index = header.indexOf(name);
    if (index < 0) throw new TypeError(`WikiContradict: the file has no column ${name}`);
    return index;
  };
  const at = Object.fromEntries(COLUMNS.map((name) => [name, column(name)]));
  const rows = new Map<string, ContradictRow>();
  for (const [index, fields] of table.entries()) {
    const where = `WikiContradict row ${index + 2}`;
    if (fields.length !== header.length)
      throw new TypeError(`${where} has ${fields.length} fields`);
    const field = (name: (typeof COLUMNS)[number]) => (fields[at[name] ?? 0] ?? '').trim();
    const [first, second] = [untagged(field('context1')), untagged(field('context2'))];
    const row: ContradictRow = {
      id: field('question_ID'),
      question: field('question'),
      contexts: first === second ? [first] : [first, second],
      answers: [field('answer1'), field('answer2')],
      kind: kindOf(field('contradictType'), where),
      url: field('url'),
      article: field('WikipediaArticleTitle'),
    };
    const earlier = rows.get(row.id);
    if (earlier !== undefined && JSON.stringify(earlier) !== JSON.stringify(row)) {
      throw new TypeError(`${where}: the question ${row.id} has two different rows`);
    }
    for (const [name, value] of Object.entries({
      id: row.id,
      question: row.question,
      url: row.url,
    })) {
      if (value === '') throw new TypeError(`${where}: ${name} is blank`);
    }
    checkSamePassage(row, field('samepassage'), where);
    rows.set(row.id, row);
  }
  return [...rows.values()];
}

/** The kinds of conflict: the strata of the class `conflicting`. */
export const KINDS = ['explicit', 'implicit'] as const;

/**
 * Every question with two passages is `conflicting`. Group: the page. The label has the kind of the
 * conflict. A page that contradicts itself (one passage) is no candidate: such a contradiction
 * often needs knowledge from outside the text, which the metric forbids.
 */
export function contradictCandidates(rows: readonly ContradictRow[]): Stratified<ContradictRow>[] {
  return rows
    .filter((row) => row.contexts.length === 2 && evidenceFits([row.question, ...row.contexts]))
    .map((row) => ({
      id: `wikicontradict-${row.id}`,
      group: row.url,
      label: inStratum('conflicting', row.kind),
      stratum: NO_STRATUM,
      value: row,
    }));
}

function rationaleOf({ answers, article, kind }: ContradictRow): string {
  const [first, second] = [clip(answers[0], 100), clip(answers[1], 100)];
  return `Two passages of the Wikipedia page "${article}" contradict each other (${kind} conflict): the first supports "${first}", the second "${second}".`;
}

/** The case of a row for the `context-sufficiency` fixture. */
export function contradictCase(row: ContradictRow, split: Split, mapping: string): RecipeCase {
  const metadata: Metadata = provenance(WIKICONTRADICT, {
    group: row.url,
    mapping,
    sourceId: row.id,
    conflictType: row.kind,
    article: row.article,
  });
  return {
    evalCase: {
      id: `wikicontradict-${row.id}`,
      input: { question: row.question },
      tags: [WIKICONTRADICT.id, row.kind],
      metadata,
    },
    output: { retrievedContexts: [...row.contexts] },
    label: 'conflicting',
    rationale: rationaleOf(row),
    split,
  };
}
