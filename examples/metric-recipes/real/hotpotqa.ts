// INVALID: the label of this set is predictable from the number of sources (every pass case has 2
// sources and every fail case has 4). It stays as dated history; `hotpotqa-v2.ts` replaces it.
//
// HotpotQA (Yang et al., EMNLP 2018), distractor setting: a multi-hop question, ten Wikipedia
// paragraphs, and the supporting sentences that people marked in two of them. The converter makes
// the `context-relevance` fixture from the validation split. The metric fails a source list that has
// a passage with a statement that neither helps to answer the question nor gives necessary
// background. So, for each question:
//   pass = the supporting sentences of each gold paragraph, one item for each paragraph, in the
//          order of the context;
//   fail = the same items plus the first two sentences of two distractor paragraphs, in the order
//          of the context. The two distractors have the smallest hash rank among those whose title
//          is no gold title.
// Both lists hold short items of about the same length, so the length of an item says nothing. The
// distractors were retrieved by the authors with a bigram TF-IDF model, so a distractor can still
// be on topic: the 30-case blind read of the development candidates (a manual audit that is not in
// the repository) decides whether this label rule stays, and the manifest counts the drops.
//
// The dataset card says CC-BY-SA-4.0 and the text is English Wikipedia: a sample is committed.
//
// Run: node examples/metric-recipes/real/hotpotqa.ts [--cache DIR] [--check] [--rewrite-manifest]
import type { Metadata } from '@evalmany/core';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { readParquet } from './shared/parquet.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, rankOf, SEED } from './shared/selection.ts';
import { inStratum, NO_STRATUM, perStratum } from './strata.ts';
import {
  arrayAt,
  recordOf,
  type Stratified,
  selectBalanced,
  shippedRubric,
  stringAt,
} from './support.ts';

const REVISION = '1908d6afbbead072334abe2965f91bd2709910ab';
const RECIPE = 'context-relevance';
const MAPPING = 'hotpotqa-context-relevance@1';
const SELECTION = { dataset: 'hotpotqa', recipe: RECIPE, seed: SEED };
/** Distractor paragraphs that a failing case adds. */
const DISTRACTORS = 2;
/** Sentences of a distractor paragraph that it contributes. */
const LEAD_SENTENCES = 2;

export const HOTPOTQA: Dataset = {
  id: 'hotpotqa',
  name: 'HotpotQA',
  host: 'huggingface',
  repo: 'hotpotqa/hotpot_qa',
  revision: REVISION,
  license: 'CC-BY-SA-4.0',
  licenseUrl: `https://huggingface.co/datasets/hotpotqa/hotpot_qa/blob/${REVISION}/README.md`,
  attribution:
    'Zhilin Yang, Peng Qi, Saizheng Zhang, Yoshua Bengio, William W. Cohen, Ruslan Salakhutdinov and Christopher D. Manning, HotpotQA: A Dataset for Diverse, Explainable Multi-hop Question Answering (EMNLP 2018), CC BY-SA 4.0; the paragraphs are English Wikipedia text (CC BY-SA)',
};

/** The file, with the SHA-256 that Hugging Face lists for it. */
export const HOTPOTQA_FILE = {
  path: 'distractor/validation-00000-of-00001.parquet',
  sha256: 'c20b638ca82b21d04fe12e14ff417ad05153d4d215a65de54497fca4e972f7c6',
} as const;

/** A paragraph of the context, as one source item: `Title: text`. */
interface Paragraph {
  readonly title: string;
  readonly text: string;
  /** True when people marked supporting sentences in it; its text is those sentences. */
  readonly gold: boolean;
}

export interface HotpotRow {
  readonly id: string;
  readonly question: string;
  /** `comparison` or `bridge`. */
  readonly type: string;
  /** The paragraphs that hold text, in the order of the context. */
  readonly paragraphs: readonly Paragraph[];
}

export interface HotpotParsed {
  readonly rows: HotpotRow[];
  readonly dropped: { noSupport: number; badSupportId: number; fewDistractors: number };
}

export const clean = (sentences: readonly string[]) =>
  sentences
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '')
    .join(' ');

/** The supporting sentences that people marked, by paragraph title. */
export function supportOf(row: Record<string, unknown>, where: string): Map<string, number[]> {
  const support = recordOf(row['supporting_facts'], `${where}.supporting_facts`);
  const titles = arrayAt(support, 'title', `${where}.supporting_facts`).map(String);
  const ids = arrayAt(support, 'sent_id', `${where}.supporting_facts`).map(Number);
  const wanted = new Map<string, number[]>();
  for (const [at, title] of titles.entries()) {
    wanted.set(title, [...(wanted.get(title) ?? []), ids[at] ?? -1]);
  }
  return wanted;
}

/** The paragraphs of the context that hold text, the gold ones as their supporting sentences. */
function paragraphsOf(
  row: Record<string, unknown>,
  wanted: ReadonlyMap<string, readonly number[]>,
  where: string,
): Paragraph[] | 'badSupportId' {
  const context = recordOf(row['context'], `${where}.context`);
  const titles = arrayAt(context, 'title', `${where}.context`).map(String);
  const sentences = arrayAt(context, 'sentences', `${where}.context`).map((paragraph, at) => {
    if (!Array.isArray(paragraph)) {
      throw new TypeError(`${where}.context.sentences[${at}] must be an array`);
    }
    return paragraph.map(String);
  });
  const paragraphs: Paragraph[] = [];
  for (const [at, title] of titles.entries()) {
    const paragraph = sentences[at] ?? [];
    const picks = wanted.get(title);
    const supporting = picks?.map((id) => paragraph[id]);
    if (supporting?.includes(undefined)) return 'badSupportId';
    const text =
      picks === undefined
        ? clean(paragraph.slice(0, LEAD_SENTENCES))
        : clean([...picks].sort((a, b) => a - b).map((id) => paragraph[id] ?? ''));
    if (text !== '')
      paragraphs.push({ title, text: `${title}: ${text}`, gold: picks !== undefined });
  }
  return paragraphs;
}

/** The questions of the file with their supporting items and their other paragraphs. */
export function hotpotRows(table: readonly Record<string, unknown>[]): HotpotParsed {
  const rows: HotpotRow[] = [];
  const dropped = { noSupport: 0, badSupportId: 0, fewDistractors: 0 };
  for (const [index, raw] of table.entries()) {
    const where = `HotpotQA row ${index}`;
    const row = recordOf(raw, where);
    const wanted = supportOf(row, where);
    const paragraphs = paragraphsOf(row, wanted, where);
    if (paragraphs === 'badSupportId') dropped.badSupportId += 1;
    else if (paragraphs.filter(({ gold }) => gold).length !== wanted.size) dropped.noSupport += 1;
    else if (paragraphs.filter(({ gold }) => !gold).length < DISTRACTORS)
      dropped.fewDistractors += 1;
    else {
      rows.push({
        id: stringAt(row, 'id', where),
        question: stringAt(row, 'question', where).trim(),
        type: stringAt(row, 'type', where),
        paragraphs,
      });
    }
  }
  return { rows, dropped };
}

/** The sources of a question: the gold items, and for a failing case two distractors. */
export function sourcesOf(row: HotpotRow, pass: boolean): string[] {
  const distractors = row.paragraphs
    .filter(({ gold }) => !gold)
    .sort((a, b) =>
      rankOf(SELECTION, `${row.id}|${a.title}`) < rankOf(SELECTION, `${row.id}|${b.title}`)
        ? -1
        : 1,
    )
    .slice(0, pass ? 0 : DISTRACTORS);
  return row.paragraphs
    .filter((paragraph) => paragraph.gold || distractors.includes(paragraph))
    .map(({ text }) => text);
}

const caseId = (row: HotpotRow, pass: boolean) => `hotpotqa-${row.id}-${pass ? 'pass' : 'fail'}`;

/** The case of one variant of a question for the `context-relevance` fixture. */
export function hotpotCase(row: HotpotRow, pass: boolean, split: Split): RecipeCase {
  const metadata: Metadata = provenance(HOTPOTQA, {
    group: row.id,
    mapping: MAPPING,
    datasetSplit: 'validation',
    questionType: row.type,
    gold: row.paragraphs.filter(({ gold }) => gold).length,
  });
  return {
    evalCase: {
      id: caseId(row, pass),
      input: { question: row.question },
      tags: [HOTPOTQA.id, pass ? 'pass' : 'fail', row.type],
      metadata,
    },
    output: { retrievedContexts: sourcesOf(row, pass) },
    label: pass,
    rationale: pass
      ? 'Each source is the supporting sentences that people marked in a gold paragraph of the question, so every statement helps to answer it.'
      : `The sources hold the supporting sentences and the first ${LEAD_SENTENCES} sentences of ${DISTRACTORS} distractor paragraphs that the question does not need.`,
    split,
  };
}

/** The question types of HotpotQA. */
const TYPES = ['bridge', 'comparison'];

/** Cases of each label in each split. */
const PER_LABEL = { development: 30, holdout: 150 } as const;

/** The fixture from the validation file: each question gives one case, a pass or a fail by rank. */
export function hotpotFixture(parsed: HotpotParsed, rubric: string): FixtureSpec {
  const typed = parsed.rows.filter(({ type }) => TYPES.includes(type));
  const candidates: Stratified<{ row: HotpotRow; pass: boolean }>[] = typed.flatMap((row) => {
    const pass = rankOf(SELECTION, `variant|${row.id}`) < '8';
    return evidenceFits([row.question, ...sourcesOf(row, pass)])
      ? [
          {
            id: caseId(row, pass),
            group: row.id,
            label: inStratum(pass ? 'pass' : 'fail', row.type),
            stratum: NO_STRATUM,
            value: { row, pass },
          },
        ]
      : [];
  });
  const quotas = (split: Split) =>
    perStratum({ pass: PER_LABEL[split], fail: PER_LABEL[split] }, TYPES);
  const picked = selectBalanced(SELECTION, candidates, {
    perLabel: { development: quotas('development'), holdout: quotas('holdout') },
  });
  return {
    recipe: RECIPE,
    rubric,
    mapping: MAPPING,
    rules: {
      redistribution:
        'committed: CC BY-SA 4.0 questions and annotations; the paragraphs are Wikipedia text, credited in the notice',
      file: HOTPOTQA_FILE.path,
      label:
        'pass: the supporting sentences of each gold paragraph, one item per paragraph; fail: the same items plus the first 2 sentences of 2 distractor paragraphs (the smallest rank among the paragraphs that no supporting fact names)',
      order: 'the order of the context of the question',
      group: 'question id',
      cap: 'none: each question gives one case; it is a pass when the first hexadecimal digit of the rank of "variant|<question id>" is below 8 (the rank of conversion step 4, with that text as the id), else a fail',
      strata: 'question type: bridge and comparison in equal parts for each label and split',
      perLabel: PER_LABEL,
      dropped: {
        ...parsed.dropped,
        otherType: parsed.rows.length - typed.length,
        bytes: typed.length - candidates.length,
      },
      limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => hotpotCase(value.row, value.pass, split)),
    ),
  };
}

export const hotpotqaConverter: Converter = {
  name: 'hotpotqa',
  datasets: [HOTPOTQA],
  async build(context): Promise<FixtureSpec[]> {
    const { file } = await context.download(HOTPOTQA, HOTPOTQA_FILE.path, HOTPOTQA_FILE.sha256);
    const table = await readParquet(file, {
      columns: ['id', 'question', 'type', 'supporting_facts', 'context'],
    });
    return [hotpotFixture(hotpotRows(table), await shippedRubric(RECIPE))];
  },
};

if (import.meta.main) await runConverter(hotpotqaConverter, process.argv.slice(2));
