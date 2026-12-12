// HotpotQA again, for `context-relevance`, with a label that no source count, source length or word
// overlap with the question predicts. The first conversion (`hotpotqa.ts`) gave a pass 2 sources and
// a fail 4, so the count alone gave the label. Here every case has one source, and the fail source
// is not a distractor of the question: HotpotQA's own distractors were retrieved for their
// similarity to the question, so those that match a gold paragraph in length and overlap are often
// on topic, and the label is then no longer clear.
//   pass = the supporting sentences of a gold paragraph of a bridge question (`Title: sentences`).
//          The text holds the answer, so it helps to answer the question; it shares at most 2
//          content words with the question and no word of its title, so a judge has to read it;
//   fail = the supporting sentences of a gold paragraph of another question. It is the first item
//          of the pool, from a start that the question id fixes, that shares as many content words
//          with the question as the pass item, no word of the title, and not the answer, and is at
//          most a quarter shorter or longer. Its sentences have the style of the pass item.
// A text that two cases hold stays in the case of the smaller rank (`rules.dropped.duplicate`), and
// no source text of the first sample (`hotpotqa`) is a source here (`rules.dropped.oldText`): the
// text models read that sample, so the sources are new by text as well as by question.
// The fail source is unrelated to the question, so a good judge scores near 100%: the set shows that
// a judge rejects off-topic context, not that it separates borderline passages. Its status is
// indicative whatever the agreement (`rules.status`).
//
// Run: node examples/metric-recipes/real/hotpotqa-v2.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Metadata } from '@trialkit/core';
import type { RecipeCase, Split } from '../recipes.ts';
import { clean, HOTPOTQA, HOTPOTQA_FILE, supportOf } from './hotpotqa.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { provenance } from './shared/dataset.ts';
import { type Earlier, earlierRule, readEarlier } from './shared/earlier.ts';
import { readParquet } from './shared/parquet.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, rankOf, SEED } from './shared/selection.ts';
import { containsPhrase, contentWords, sharedCount } from './shared/words.ts';
import { NO_STRATUM } from './strata.ts';
import { arrayAt, recordOf, selectBalanced, shippedRubric, stringAt, textKey } from './support.ts';

const RECIPE = 'context-relevance';
export const HOTPOTQA_V2_MAPPING = 'hotpotqa-v2-context-relevance@1';
const SELECTION = { dataset: HOTPOTQA.id, recipe: RECIPE, seed: SEED };
/** The most content words that a pass item shares with its question. */
const MAX_SHARED = 2;
/** How far the fail item may differ in length from the pass item, as a share of its length. */
const LENGTH_TOLERANCE = 0.25;
/** The shortest answer that counts as text of the answer: `yes` and `no` do not. */
const MIN_ANSWER_LENGTH = 3;
/** Cases of each label in each split. */
const PER_LABEL = { development: 30, holdout: 150 } as const;

/** The supporting sentences that people marked in a gold paragraph: `Title: sentences`. */
export interface Item {
  readonly title: string;
  readonly text: string;
}

export interface Question {
  readonly id: string;
  readonly question: string;
  readonly answer: string;
  /** `comparison` or `bridge`. */
  readonly type: string;
  /** The gold paragraphs that hold text, in the order of the context. */
  readonly items: readonly Item[];
}

export interface Questions {
  readonly rows: Question[];
  readonly dropped: { noSupport: number; badSupportId: number };
}

/** The gold paragraphs of a context as items, or `badSupportId` for a sentence that is not there. */
function itemsOf(
  row: Record<string, unknown>,
  wanted: ReadonlyMap<string, readonly number[]>,
  where: string,
): Item[] | 'badSupportId' {
  const context = recordOf(row['context'], `${where}.context`);
  const titles = arrayAt(context, 'title', `${where}.context`).map(String);
  const sentences = arrayAt(context, 'sentences', `${where}.context`).map((paragraph, at) => {
    if (!Array.isArray(paragraph)) {
      throw new TypeError(`${where}.context.sentences[${at}] must be an array`);
    }
    return paragraph.map(String);
  });
  const items: Item[] = [];
  for (const [at, title] of titles.entries()) {
    const picks = wanted.get(title);
    if (picks === undefined) continue;
    const paragraph = sentences[at] ?? [];
    const marked = picks.map((id) => paragraph[id]);
    if (marked.some((sentence) => sentence === undefined)) return 'badSupportId';
    const text = clean([...picks].sort((a, b) => a - b).map((id) => paragraph[id] ?? ''));
    if (text !== '') items.push({ title, text: `${title}: ${text}` });
  }
  return items;
}

/** The questions of the file with the supporting items of their gold paragraphs. */
export function hotpotQuestions(table: readonly Record<string, unknown>[]): Questions {
  const rows: Question[] = [];
  const dropped = { noSupport: 0, badSupportId: 0 };
  for (const [index, raw] of table.entries()) {
    const where = `HotpotQA row ${index}`;
    const row = recordOf(raw, where);
    const wanted = supportOf(row, where);
    const items = itemsOf(row, wanted, where);
    if (items === 'badSupportId') dropped.badSupportId += 1;
    else if (items.length !== wanted.size) dropped.noSupport += 1;
    else {
      rows.push({
        id: stringAt(row, 'id', where),
        question: stringAt(row, 'question', where).trim(),
        answer: stringAt(row, 'answer', where).trim(),
        type: stringAt(row, 'type', where),
        items,
      });
    }
  }
  return { rows, dropped };
}

/** An item of the pool of fail sources, with what the match reads. */
export interface PoolItem {
  readonly group: string;
  readonly item: Item;
  readonly words: ReadonlySet<string>;
}

/** True when the words of the answer follow each other in the text (`ham` is no part of `Hamlet`). */
export const holdsAnswer = (answer: string, text: string) =>
  answer.length >= MIN_ANSWER_LENGTH &&
  answer.toLowerCase() !== 'yes' &&
  containsPhrase(text, answer);

/** The items of all questions, in the order of the hash of their question and title. */
export function poolOf(rows: readonly Question[]): PoolItem[] {
  return rows
    .flatMap(({ id, items }) =>
      items.map((item) => ({
        group: id,
        item,
        words: contentWords(item.text),
        order: rankOf(SELECTION, `pool|${id}|${item.title}`),
      })),
    )
    .sort((a, b) => (a.order < b.order ? -1 : 1));
}

/** A pass item of a question and the fail item that matches it. */
export interface Pair {
  readonly pass: Item;
  readonly fail: PoolItem;
}

/**
 * The pair of a question, or why it has none: no gold item that holds the answer and shares at most
 * `MAX_SHARED` content words and no title word with the question (`noGold`), or no item of another
 * question that matches it (`noMatch`).
 */
export function pairOf(row: Question, pool: readonly PoolItem[]): Pair | 'noGold' | 'noMatch' {
  const question = contentWords(row.question);
  const usable = row.items.filter(
    ({ title, text }) =>
      holdsAnswer(row.answer, text) &&
      sharedCount(question, contentWords(title)) === 0 &&
      sharedCount(question, contentWords(text)) <= MAX_SHARED,
  );
  const pass =
    usable.length === 2 && rankOf(SELECTION, `gold|${row.id}`) >= '8' ? usable[1] : usable[0];
  if (pass === undefined) return 'noGold';
  const shared = sharedCount(question, contentWords(pass.text));
  const start = Math.floor(
    (Number.parseInt(rankOf(SELECTION, `start|${row.id}`).slice(0, 8), 16) / 2 ** 32) * pool.length,
  );
  for (let step = 0; step < pool.length; step += 1) {
    const fail = pool[(start + step) % pool.length];
    if (
      fail !== undefined &&
      fail.group !== row.id &&
      Math.abs(fail.item.text.length - pass.text.length) <= LENGTH_TOLERANCE * pass.text.length &&
      sharedCount(question, contentWords(fail.item.title)) === 0 &&
      sharedCount(question, fail.words) === shared &&
      !holdsAnswer(row.answer, fail.item.text)
    ) {
      return { pass, fail };
    }
  }
  return 'noMatch';
}

const caseId = (row: Question, pass: boolean) => `hotpotqa-v2-${row.id}-${pass ? 'pass' : 'fail'}`;

/** The case of one question for the `context-relevance` fixture. */
export function hotpotCase(row: Question, pair: Pair, pass: boolean, split: Split): RecipeCase {
  const metadata: Metadata = provenance(HOTPOTQA, {
    group: row.id,
    mapping: HOTPOTQA_V2_MAPPING,
    datasetSplit: 'validation',
    questionType: row.type,
    ...(!pass && { sourceGroup: pair.fail.group }),
  });
  return {
    evalCase: {
      id: caseId(row, pass),
      input: { question: row.question },
      tags: [HOTPOTQA.id, pass ? 'pass' : 'fail', row.type],
      metadata,
    },
    output: { retrievedContexts: [pass ? pair.pass.text : pair.fail.item.text] },
    label: pass,
    rationale: pass
      ? 'The source is the supporting sentences that people marked in a gold paragraph of the question, and it holds the answer, so it helps to answer the question.'
      : 'The source is the supporting sentences of a gold paragraph of another question. It shares no title word with this question and does not hold the answer, so it is unrelated.',
    split,
  };
}

const OLD_SAMPLE = fileURLToPath(
  new URL('./samples/hotpotqa/context-relevance.v1.json', import.meta.url),
);

/** The source texts of the first HotpotQA sample, by `textKey`: the text models have read them. */
export async function readOldTexts(): Promise<ReadonlySet<string>> {
  const where = 'the first HotpotQA sample';
  const sample = recordOf(JSON.parse(await readFile(OLD_SAMPLE, 'utf8')), where);
  return new Set(
    arrayAt(sample, 'cases', where).flatMap((item, at) => {
      const output = recordOf(recordOf(item, `${where}.cases[${at}]`)['output'], where);
      return arrayAt(output, 'retrievedContexts', where).map((text) => textKey(String(text)));
    }),
  );
}

/** The fixture from the validation file: each question gives one case, a pass or a fail by rank. */
export function hotpotFixture(
  parsed: Questions,
  rubric: string,
  earlier: Earlier,
  oldTexts: ReadonlySet<string>,
): FixtureSpec {
  const dropped = {
    ...parsed.dropped,
    otherType: 0,
    noGold: 0,
    noMatch: 0,
    oldText: 0,
    bytes: 0,
    duplicate: 0,
  };
  const fresh = parsed.rows
    .filter(({ id }) => !earlier.groups.has(id))
    .map((row) => {
      const items = row.items.filter(({ text }) => !oldTexts.has(textKey(text)));
      dropped.oldText += row.items.length - items.length;
      return { ...row, items };
    });
  const bridge = fresh.filter(({ type }) => type === 'bridge');
  const pool = poolOf(fresh);
  dropped.otherType = fresh.length - bridge.length;
  const found = bridge.flatMap((row) => {
    const pair = pairOf(row, pool);
    if (pair === 'noGold' || pair === 'noMatch') {
      dropped[pair] += 1;
      return [];
    }
    const pass = rankOf(SELECTION, `variant|${row.id}`) < '8';
    if (!evidenceFits([row.question, (pass ? pair.pass : pair.fail.item).text])) {
      dropped.bytes += 1;
      return [];
    }
    return [
      {
        id: caseId(row, pass),
        group: row.id,
        label: pass ? 'pass' : 'fail',
        stratum: NO_STRATUM,
        value: { row, pair, pass },
      },
    ];
  });
  // A text that two cases hold stays in the case of the smaller rank.
  const seen = new Set<string>();
  const candidates = found
    .sort((a, b) => (rankOf(SELECTION, a.id) < rankOf(SELECTION, b.id) ? -1 : 1))
    .filter(({ value: { pair, pass } }) => {
      const key = textKey((pass ? pair.pass : pair.fail.item).text);
      if (seen.has(key)) {
        dropped.duplicate += 1;
        return false;
      }
      seen.add(key);
      return true;
    });
  const picked = selectBalanced(SELECTION, candidates, {
    perLabel: {
      development: { pass: PER_LABEL.development, fail: PER_LABEL.development },
      holdout: { pass: PER_LABEL.holdout, fail: PER_LABEL.holdout },
    },
  });
  return {
    recipe: RECIPE,
    rubric,
    mapping: HOTPOTQA_V2_MAPPING,
    rules: {
      redistribution:
        'committed: CC BY-SA 4.0 questions and annotations; the paragraphs are Wikipedia text, credited in the notice',
      file: HOTPOTQA_FILE.path,
      ...earlierRule(earlier),
      texts: `no source text of the first sample (${earlier.manifest}) is a source here: the items whose text it holds are left out, so the sources are new by text as well as by question`,
      label: `pass: the supporting sentences of a gold paragraph of a bridge question that holds the answer, shares at most ${MAX_SHARED} content words with the question and no word of its title; fail: the supporting sentences of a gold paragraph of another question that shares as many content words with the question as the pass item, no title word and no answer, within ${LENGTH_TOLERANCE * 100}% of its length (the first such item in the order of the hash of the question id)`,
      words: 'the content words of real/shared/content-words.json',
      order: 'one source for each case',
      group: 'question id',
      cap: 'none: each question gives one case; it is a pass when the first hexadecimal digit of the rank of "variant|<question id>" is below 8 (the rank of conversion step 4, with that text as the id), else a fail',
      strata: 'none: bridge questions only',
      perLabel: PER_LABEL,
      status:
        'indicative: the fail sources are unrelated to the question, so a good judge scores near 100%; the set shows that a judge rejects off-topic context, not that it separates borderline passages',
      eligible: candidates.length,
      dropped,
      limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => hotpotCase(value.row, value.pair, value.pass, split)),
    ),
  };
}

export const hotpotqaV2Converter: Converter = {
  name: 'hotpotqa-v2',
  datasets: [HOTPOTQA],
  async build(context): Promise<FixtureSpec[]> {
    const { file } = await context.download(HOTPOTQA, HOTPOTQA_FILE.path, HOTPOTQA_FILE.sha256);
    const table = await readParquet(file, {
      columns: ['id', 'question', 'type', 'answer', 'supporting_facts', 'context'],
    });
    const earlier = await readEarlier('hotpotqa', RECIPE);
    const rubric = await shippedRubric(RECIPE);
    return [hotpotFixture(hotpotQuestions(table), rubric, earlier, await readOldTexts())];
  },
};

if (import.meta.main) await runConverter(hotpotqaV2Converter, process.argv.slice(2));
