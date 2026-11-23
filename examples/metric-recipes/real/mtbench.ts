// MT-Bench human judgments (LMSYS): experts compared the answers of two of six models to one of 80
// questions, in the first and in the second turn of a conversation. A case is a question of the
// first turn with the two first answers, and its label is the side that every expert chose,
// `candidate`, `baseline` or `tie`: the `preference` recipe. The side of each model is a seeded coin
// flip. An item needs at least two votes, all alike: with a vote that differs a label is a coin
// flip, and with one vote an opinion. Of the 910 items of the pinned file, 715 have no vote that
// differs, but 425 of them have one vote only: 290 items remain, 47 of them ties. A tie is the weak
// class even then (a blind read, not in the repository, agreed with 0 of 4 unanimous ties), so
// `metadata.tie` marks it and the results report it apart. `metadata.identical` marks the 5 items
// whose two answers are the same text, all of them ties.
//
// Run: node examples/metric-recipes/real/mtbench.ts [--cache DIR] [--check] [--rewrite-manifest]
import type { Metadata } from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { readParquet } from './shared/parquet.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, rankOf, SEED } from './shared/selection.ts';
import { NO_STRATUM } from './strata.ts';
import {
  arrayAt,
  numberAt,
  recordOf,
  type Stratified,
  selectBalanced,
  stringAt,
} from './support.ts';

const REVISION = 'f7d2896d2cc5d80f8b55c2bbc722613555233c25';
const RECIPE = 'preference';
const MAPPING = 'mtbench-preference@2';

/** The dataset card says `license: cc-by-4.0`. */
export const MTBENCH: Dataset = {
  id: 'mtbench',
  name: 'MT-Bench human judgments',
  host: 'huggingface',
  repo: 'lmsys/mt_bench_human_judgments',
  revision: REVISION,
  license: 'CC-BY-4.0',
  licenseUrl: `https://huggingface.co/datasets/lmsys/mt_bench_human_judgments/blob/${REVISION}/README.md`,
  attribution:
    'MT-Bench human judgments (Zheng et al., LMSYS, 2023; CC BY 4.0); the answers come from GPT-4, GPT-3.5-turbo, Claude-v1, Vicuna-13B, Alpaca-13B and LLaMA-13B, whose providers may set terms for their outputs',
};

/** The file of the expert votes, with the SHA-256 that Hugging Face lists for it. */
export const MTBENCH_FILE = {
  path: 'data/human-00000-of-00001-25f4910818759289.parquet',
  sha256: '4877bc46a40929f4082c3c79593700fb897b1d6c7f4c473032694a01322f5769',
} as const;

export const MTBENCH_COLUMNS = [
  'question_id',
  'model_a',
  'model_b',
  'winner',
  'conversation_a',
  'conversation_b',
  'turn',
] as const;

/**
 * What "better" means here, after the instructions of the MT-Bench judge prompt (Zheng et al.,
 * 2023, appendix A). The recipe needs an application rubric, and the fictional fixture's one is
 * about a customer-service policy.
 */
export const RUBRIC =
  "Better means the response that follows the user's instructions and answers the user's question better. Consider helpfulness, relevance, accuracy, depth, creativity and level of detail. The length of a response and the name of its assistant are not merits.";

/** One question and the two models that answered it, with the first answers and every expert vote. */
export interface Duel {
  readonly questionId: number;
  /** The two models in text order. */
  readonly models: readonly [string, string];
  readonly request: string;
  readonly answers: Readonly<Record<string, string>>;
  /** The model that each vote chose, or `tie`. */
  readonly votes: readonly string[];
}

interface Side {
  readonly model: string;
  readonly answer: string;
}

/** One expert vote on the first turn. */
interface Vote {
  readonly questionId: number;
  readonly request: string;
  readonly sides: readonly [Side, Side];
  /** The model that won, or `tie`. */
  readonly choice: string;
}

/** The first user turn and the first answer of one side of a row. */
function sideOf(row: Record<string, unknown>, side: 'a' | 'b', where: string) {
  const turns = arrayAt(row, `conversation_${side}`, where).map((turn, index) => {
    const entry = recordOf(turn, `${where}.conversation_${side}[${index}]`);
    return { role: stringAt(entry, 'role', where), content: stringAt(entry, 'content', where) };
  });
  const [request, answer] = turns;
  if (request?.role !== 'user' || answer?.role !== 'assistant') {
    throw new TypeError(
      `${where}: conversation_${side} must start with a user and an assistant turn`,
    );
  }
  return {
    request: request.content,
    model: stringAt(row, `model_${side}`, where),
    answer: answer.content,
  };
}

/** The vote of a row on the first turn, or undefined for a vote on the second turn. */
function voteOf(raw: unknown, where: string): Vote | undefined {
  const row = recordOf(raw, where);
  if (numberAt(row, 'turn', where) !== 1) return undefined;
  const [a, b] = [sideOf(row, 'a', where), sideOf(row, 'b', where)];
  if (a.request !== b.request) {
    throw new TypeError(`${where}: both conversations must start with the same user turn`);
  }
  const winner = stringAt(row, 'winner', where);
  if (winner !== 'model_a' && winner !== 'model_b' && winner !== 'tie') {
    throw new TypeError(
      `${where}: winner must be model_a, model_b or tie, got ${describeValue(winner)}`,
    );
  }
  const choice = { model_a: a.model, model_b: b.model, tie: 'tie' }[winner];
  return {
    questionId: numberAt(row, 'question_id', where),
    request: a.request,
    sides: [a, b],
    choice,
  };
}

/**
 * The first-turn items of the votes table: one for each question and pair of models, with the
 * votes in file order. A model gave one first answer to a question, which every row must repeat.
 */
export function duelsOf(table: readonly Record<string, unknown>[]): Duel[] {
  const first = new Map<string, string>();
  const duels = new Map<string, { duel: Omit<Duel, 'votes'>; votes: string[] }>();
  for (const [index, raw] of table.entries()) {
    const where = `MT-Bench row ${index + 1}`;
    const vote = voteOf(raw, where);
    if (vote === undefined) continue;
    for (const { model, answer } of vote.sides) {
      const answerKey = `${vote.questionId}|${model}`;
      if (first.get(answerKey) !== undefined && first.get(answerKey) !== answer) {
        throw new TypeError(
          `${where}: ${model} has two first answers to question ${vote.questionId}`,
        );
      }
      first.set(answerKey, answer);
    }
    const [a, b] =
      vote.sides[0].model < vote.sides[1].model
        ? vote.sides
        : ([vote.sides[1], vote.sides[0]] as const);
    const key = `${vote.questionId}|${a.model}|${b.model}`;
    const entry = duels.get(key) ?? {
      duel: {
        questionId: vote.questionId,
        models: [a.model, b.model] as const,
        request: vote.request.trim(),
        answers: { [a.model]: a.answer.trim(), [b.model]: b.answer.trim() },
      },
      votes: [],
    };
    entry.votes.push(vote.choice);
    duels.set(key, entry);
  }
  return [...duels.values()].map(({ duel, votes }) => ({ ...duel, votes }));
}

/** An item needs at least this many votes, and every one of them for the same choice. */
export const MIN_VOTES = 2;

/**
 * The choice that every vote made, or undefined. One vote is one expert's opinion, and a vote that
 * differs makes the label a coin flip, so an item with either has no label. A tie is a choice: a
 * unanimous tie is a label too.
 */
export function unanimousOf(votes: readonly string[]): string | undefined {
  const [first] = votes;
  if (first === undefined || votes.length < MIN_VOTES) return undefined;
  return votes.every((vote) => vote === first) ? first : undefined;
}

/** One item to select: a duel with its verdict and the model that plays the candidate. */
export interface Item {
  readonly duel: Duel;
  readonly candidate: string;
  readonly baseline: string;
  readonly label: 'candidate' | 'baseline' | 'tie';
  /** The number of votes, all for the label. */
  readonly votes: number;
}

export const itemId = ({ questionId, models }: Duel) => `mtbench-${questionId}-${models.join('-')}`;

/**
 * The items on which every expert voted alike. The coin flip is the rank of the item: an even
 * first digit makes model `a` the candidate.
 */
export function mtbenchCandidates(duels: readonly Duel[]): Stratified<Item>[] {
  const selection = { dataset: MTBENCH.id, recipe: RECIPE, seed: SEED };
  return duels.flatMap((duel) => {
    const choice = unanimousOf(duel.votes);
    const [a, b] = duel.models;
    const texts = [duel.request, duel.answers[a] ?? '', duel.answers[b] ?? ''];
    if (choice === undefined || !evidenceFits(texts)) return [];
    const aPlaysCandidate =
      Number.parseInt(rankOf(selection, `${itemId(duel)}|side`).charAt(0), 16) % 2 === 0;
    const [candidate, baseline] = aPlaysCandidate ? [a, b] : [b, a];
    let label: Item['label'] = 'tie';
    if (choice !== 'tie') label = choice === candidate ? 'candidate' : 'baseline';
    return [
      {
        id: itemId(duel),
        group: String(duel.questionId),
        label,
        stratum: NO_STRATUM,
        value: { duel, candidate, baseline, label, votes: duel.votes.length },
      },
    ];
  });
}

function rationaleOf({ candidate, baseline, label, votes }: Item): string {
  const chose = {
    candidate: `the candidate (${candidate})`,
    baseline: `the baseline (${baseline})`,
    tie: 'a tie',
  }[label];
  return `All ${votes} expert votes on the first turn chose ${chose}.`;
}

/** The case of an item for the `preference` fixture. */
export function mtbenchCase(item: Item, split: Split): RecipeCase {
  const { duel, candidate, baseline, label, votes } = item;
  const metadata: Metadata = provenance(MTBENCH, {
    group: String(duel.questionId),
    mapping: MAPPING,
    sourceId: itemId(duel),
    datasetSplit: 'human',
    questionId: duel.questionId,
    candidateModel: candidate,
    baselineModel: baseline,
    votes,
    tie: label === 'tie',
    identical: duel.answers[candidate] === duel.answers[baseline],
  });
  return {
    evalCase: {
      id: itemId(duel),
      input: { request: duel.request },
      tags: [MTBENCH.id, label],
      metadata,
    },
    output: { baseline: duel.answers[baseline] ?? '', candidate: duel.answers[candidate] ?? '' },
    label,
    rationale: rationaleOf(item),
    split,
  };
}

/** The most items of one question over all labels: the same answers recur in every pair of models. */
export const ITEMS_PER_QUESTION = 4;

/**
 * At most 4 items of each question over all labels, by rank. The cap comes before the balance of
 * labels, and keeps 43 of the 47 unanimous ties.
 */
export function capPerQuestion(items: readonly Stratified<Item>[]): Stratified<Item>[] {
  const selection = { dataset: MTBENCH.id, recipe: RECIPE, seed: SEED };
  const ranked = items
    .map((item) => ({ item, rank: rankOf(selection, item.id) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .map(({ item }) => item);
  const kept = new Map<string, Stratified<Item>[]>();
  for (const item of ranked) kept.set(item.group, [...(kept.get(item.group) ?? []), item]);
  return [...kept.values()].flatMap((group) => group.slice(0, ITEMS_PER_QUESTION));
}

type Counts = Readonly<Record<Split, Readonly<Record<string, number>>>>;

/**
 * Cases of each label and split. The plan names 15 in development and 100 in the holdout. The 47
 * unanimous ties are the scarcest label (43 after the cap), so a tie gets 10 and 30 where the
 * other labels get 15 and 45.
 */
const PER_LABEL: Counts = {
  development: { candidate: 15, baseline: 15, tie: 10 },
  holdout: { candidate: 45, baseline: 45, tie: 30 },
};

/** The fixture of the unanimous items of the duels, capped per question, in the counts of `perLabel`. */
export function mtbenchFixture(duels: readonly Duel[], perLabel: Counts = PER_LABEL): FixtureSpec {
  const picked = selectBalanced(
    { dataset: MTBENCH.id, recipe: RECIPE, seed: SEED },
    capPerQuestion(mtbenchCandidates(duels)),
    { perLabel },
  );
  const cases = (['development', 'holdout'] as const).flatMap((split) =>
    picked[split].map(({ value }) => mtbenchCase(value, split)),
  );
  return {
    recipe: RECIPE,
    rubric: RUBRIC,
    mapping: MAPPING,
    rules: {
      redistribution:
        'committed: CC BY 4.0; the answers come from models whose providers may set terms for them, named in the notice',
      file: MTBENCH_FILE.path,
      turn: 1,
      items: 'one for each question and pair of models, with the votes of all experts',
      label:
        'the choice that every vote made, with at least 2 votes: candidate, baseline or tie; an item with a vote that differs, or with one vote, is dropped',
      ties: 'reported apart: metadata.tie is true on a tie, the weak class even when unanimous; keep ties out of the headline agreement',
      sides: 'a seeded coin flip for each item decides which of the two models is the candidate',
      group: 'question id',
      cap: `${ITEMS_PER_QUESTION} per question over all labels, by rank`,
      perLabel,
      limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
    },
    cases,
  };
}

export const mtbenchConverter: Converter = {
  name: 'mtbench',
  datasets: [MTBENCH],
  async build(context): Promise<FixtureSpec[]> {
    const { file } = await context.download(MTBENCH, MTBENCH_FILE.path, MTBENCH_FILE.sha256);
    return [mtbenchFixture(duelsOf(await readParquet(file, { columns: MTBENCH_COLUMNS })))];
  },
};

if (import.meta.main) await runConverter(mtbenchConverter, process.argv.slice(2));
