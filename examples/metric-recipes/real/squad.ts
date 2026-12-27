// SQuAD 2.0 (Stanford): crowd workers wrote questions about Wikipedia paragraphs, and, for the
// unanswerable half, questions that look answerable but that the paragraph does not answer. A
// paragraph with a question is a source list of one that is `sufficient` or `insufficient` for it.
// This module holds what is specific to the dataset; `sufficiency.ts` mixes it with MuSiQue and
// WikiContradict into the `context-sufficiency` fixture.
import type { Metadata } from '@evalmany/core';
import type { RecipeCase, Split } from '../recipes.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { evidenceFits } from './shared/selection.ts';
import { arrayAt, clip, recordOf, type Stratified, stringAt } from './support.ts';

const REVISION = '3ffb306f725f7d2ce8394bc1873b24868140c412';

/** The dataset card says `license: cc-by-sa-4.0`, and the SQuAD page says the same of the files. */
export const SQUAD: Dataset = {
  id: 'squad',
  name: 'SQuAD 2.0',
  host: 'huggingface',
  repo: 'rajpurkar/squad_v2',
  revision: REVISION,
  license: 'CC-BY-SA-4.0',
  licenseUrl: 'https://rajpurkar.github.io/SQuAD-explorer/',
  attribution:
    'SQuAD 2.0 (Rajpurkar, Jia and Liang, 2018; CC BY-SA 4.0); paragraphs: Wikipedia contributors (CC BY-SA)',
};

/** The validation file, with the SHA-256 that Hugging Face lists for it. */
export const SQUAD_FILE = {
  path: 'squad_v2/validation-00000-of-00001.parquet',
  sha256: '0560174ab095c5ac0a8c8dc8da05f1625453c45a77e4ce9cabc6947ddfdd24cb',
} as const;

/** The columns that the converter reads. */
export const SQUAD_COLUMNS = ['id', 'title', 'context', 'question', 'answers'] as const;

export interface SquadRow {
  readonly id: string;
  /** The article: the group of the case. */
  readonly title: string;
  readonly context: string;
  readonly question: string;
  /** The first gold answer, or undefined for a question that the paragraph does not answer. */
  readonly answer: string | undefined;
}

/** The rows of the validation file, as `readParquet` gives them. */
export function squadRows(table: readonly Record<string, unknown>[]): SquadRow[] {
  return table.map((raw, index) => {
    const where = `SQuAD row ${index + 1}`;
    const row = recordOf(raw, where);
    const [answer] = arrayAt(
      recordOf(row['answers'], `${where}.answers`),
      'text',
      `${where}.answers`,
    );
    if (answer !== undefined && typeof answer !== 'string') {
      throw new TypeError(`${where}.answers.text must hold strings`);
    }
    return {
      id: stringAt(row, 'id', where),
      title: stringAt(row, 'title', where),
      context: stringAt(row, 'context', where).trim(),
      question: stringAt(row, 'question', where).trim(),
      answer,
    };
  });
}

/** An answerable question is `sufficient`, an unanswerable one `insufficient`. Group: the article. */
export function squadCandidates(rows: readonly SquadRow[]): Stratified<SquadRow>[] {
  return rows
    .filter((row) => evidenceFits([row.question, row.context]))
    .map((row) => ({
      id: `squad-${row.id}`,
      group: row.title,
      label: row.answer === undefined ? 'insufficient' : 'sufficient',
      stratum: SQUAD.id,
      value: row,
    }));
}

function rationaleOf(row: SquadRow): string {
  return row.answer === undefined
    ? `Crowd workers wrote this question about the paragraph on "${row.title}" so that it looks answerable, and the paragraph does not answer it.`
    : `The paragraph on "${row.title}" holds the gold answer "${clip(row.answer, 120)}".`;
}

/** The case of a row for the `context-sufficiency` fixture. */
export function squadCase(row: SquadRow, split: Split, mapping: string): RecipeCase {
  const label = row.answer === undefined ? 'insufficient' : 'sufficient';
  const metadata: Metadata = provenance(SQUAD, {
    group: row.title,
    mapping,
    sourceId: row.id,
    datasetSplit: 'validation',
  });
  return {
    evalCase: {
      id: `squad-${row.id}`,
      input: { question: row.question },
      tags: [SQUAD.id, label],
      metadata,
    },
    output: { retrievedContexts: [row.context] },
    label,
    rationale: rationaleOf(row),
    split,
  };
}
