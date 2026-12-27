// EVOUNA (Wang et al., NeurIPS 2023): questions of Natural Questions and TriviaQA, golden answers,
// and the answers of five systems (DPR+FiD, GPT-3.5, ChatGPT, GPT-4 and Bing Chat) with human
// correctness labels. This converter makes an `answer-correctness` fixture: the question, the golden
// answers as the reference and the system answer as the answer.
//
// The authors judged "correct according to the question and golden answers", and with a direct
// answer followed by an explanation they judged the direct answer only. That is the rule of the
// metric: an extra claim that the reference neither supports nor contradicts does not fail. They
// also mark spelling mistakes wrong, and an answer that is coarser than the golden answer correct
// when the question allows it ("1840s"); the metric does not say either. They keep golden answers
// with only factual errors. They drop time-sensitive questions and golden answers with structure or
// format errors (`improper`). A row without a judgment for a system is not a case for that system.
//
// The repository is Apache-2.0. The questions are Natural Questions (CC BY-SA 3.0) and TriviaQA
// text, and the answers are outputs of OpenAI, Microsoft and Meta systems whose providers may set
// terms, as for the MT-Bench answers. A sample is committed; the notice names all of them.
//
// Run: node examples/metric-recipes/real/evouna.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import type { Metadata } from '@evalmany/core';
import { describeValue, isPlainObject, trimText } from '@evalmany/core/util';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { BuildContext, Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { earlierRule, type Rerun } from './shared/earlier.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, SEED } from './shared/selection.ts';
import { inStratum, NO_STRATUM, perStratum } from './strata.ts';
import { type Stratified, selectBalanced, shippedRubric } from './support.ts';

const REVISION = '90007d39d4ef0720984f80d56a586c66d6241e70';
const RECIPE = 'answer-correctness';
const MAPPING = 'evouna-answer-correctness@1';

/** The pinned repository states its license in LICENSE and says that the data is under it. */
export const EVOUNA: Dataset = {
  id: 'evouna',
  name: 'EVOUNA (Evaluating Open-QA Evaluation)',
  host: 'github',
  repo: 'wangcunxiang/QA-Eval',
  revision: REVISION,
  license: 'Apache-2.0',
  licenseUrl: `https://github.com/wangcunxiang/QA-Eval/blob/${REVISION}/LICENSE`,
  attribution:
    'Cunxiang Wang, Sirui Cheng, Qipeng Guo, Yuanhao Yue, Bowen Ding, Zhikun Xu, Yidong Wang, Xiangkun Hu, Zheng Zhang and Yue Zhang, Evaluating Open-QA Evaluation (NeurIPS 2023 Datasets and Benchmarks); Apache-2.0 covers their labels and compilation. The TriviaQA questions are under the license that the TriviaQA authors state (Apache-2.0); the answers are outputs of DPR+FiD, GPT-3.5, ChatGPT, GPT-4 and Bing Chat, whose providers may set terms',
};

/** The questions and golden answers of Natural Questions: the notice credits them next to the labels. */
export const EVOUNA_NQ: Dataset = {
  id: 'evouna-nq',
  name: 'Natural Questions questions and golden answers in EVOUNA',
  host: 'github',
  repo: 'wangcunxiang/QA-Eval',
  revision: REVISION,
  license: 'CC-BY-SA-3.0',
  licenseUrl: 'https://creativecommons.org/licenses/by-sa/3.0/',
  attribution:
    'Natural Questions (Kwiatkowski et al., Google, 2019), questions and golden answers, CC BY-SA 3.0; EVOUNA/NQ.json holds them',
};

/** SHA-256 of each file at the pinned revision. */
export const EVOUNA_FILES = {
  nq: {
    path: 'EVOUNA/NQ.json',
    sha256: '617c7fd95fe4177f39e2304c943cc0abbdbf539bc8a4fb61aeaef255bed503a1',
  },
  tq: {
    path: 'EVOUNA/TQ.json',
    sha256: 'e01709ec6b979d3976f2f8f676dab2e2aea50e0a07f3c66d70dae358e5360d23',
  },
} as const;

export const EVOUNA_MODELS = ['fid', 'gpt35', 'chatgpt', 'gpt4', 'newbing'] as const;
type Model = (typeof EVOUNA_MODELS)[number];
type Source = keyof typeof EVOUNA_FILES;
const SOURCES = Object.keys(EVOUNA_FILES) as Source[];
/** A stratum is a question source and a system: the label never depends on either. */
const STRATA = SOURCES.flatMap((source) => EVOUNA_MODELS.map((model) => `${source}-${model}`));

export interface EvounaRow {
  readonly id: string;
  readonly source: Source;
  /** The position of the row in its file. */
  readonly index: number;
  readonly model: Model;
  readonly question: string;
  readonly golden: string;
  readonly reference: string;
  readonly answer: string;
  readonly group: string;
  readonly label: boolean;
}

export interface EvounaParsed {
  readonly rows: EvounaRow[];
  readonly dropped: {
    /** Rows that the authors marked improper. */
    improper: number;
    /** Rows with no question or no usable golden answer. */
    noQuestionOrGold: number;
    /** Answers without a human judgment. */
    unjudged: number;
    noAnswer: number;
    bytes: number;
  };
}

/** The golden answers of a row, `/`-separated by the authors, as one reference text. */
export function referenceOf(golden: string): string {
  const options = [
    ...new Set(
      golden
        .split('/')
        .map((part) => trimText(part))
        .filter((part) => part !== ''),
    ),
  ];
  const [only, ...more] = options;
  if (only === undefined) return '';
  // The first of a list is not the main answer: the authors judged against all of them.
  return more.length === 0 ? only : `Any one of these answers is correct: ${options.join('; ')}`;
}

/** The questions of one file go together by lowercase, whitespace-normalized text. */
export const evounaGroup = (question: string): string =>
  `question:${question.replace(/\s+/g, ' ').trim().toLowerCase()}`;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && trimText(value) !== '' ? value : undefined;

type Dropped = keyof EvounaParsed['dropped'];
type Question = { question: string; golden: string; reference: string };

/** The question and golden answers of a row, or why the row is dropped. */
function questionOf(row: Record<string, unknown>, where: string): Question | Dropped {
  if (typeof row['improper'] !== 'boolean') {
    throw new TypeError(
      `${where}.improper must be a boolean, got ${describeValue(row['improper'])}`,
    );
  }
  if (row['improper']) return 'improper';
  const question = text(row['question']);
  const golden = text(row['golden_answer']);
  const reference = golden === undefined ? '' : referenceOf(golden);
  if (question === undefined || golden === undefined || reference === '') {
    return 'noQuestionOrGold';
  }
  return { question, golden, reference };
}

/** The case of one system's answer to a question, or why it is dropped. */
function answerRow(
  row: Record<string, unknown>,
  where: string,
  model: Model,
  { question, golden, reference }: Question,
): Omit<EvounaRow, 'id' | 'source' | 'index' | 'model'> | Dropped {
  const judged: unknown = row[`judge_${model}`];
  if (judged === null || judged === undefined) return 'unjudged';
  if (typeof judged !== 'boolean') {
    throw new TypeError(
      `${where}.judge_${model} must be a boolean or null, got ${describeValue(judged)}`,
    );
  }
  const answer = text(row[`answer_${model}`]);
  if (answer === undefined) return 'noAnswer';
  if (!evidenceFits([question, reference, answer])) return 'bytes';
  return { question, golden, reference, answer, group: evounaGroup(question), label: judged };
}

/** The cases of one EVOUNA file: a case for each system answer that a person judged. */
export function evounaRows(fileText: string, source: Source): EvounaParsed {
  const table: unknown = JSON.parse(fileText);
  if (!Array.isArray(table)) {
    throw new TypeError(`${source}: the file must be an array, got ${describeValue(table)}`);
  }
  const rows: EvounaRow[] = [];
  const dropped = { improper: 0, noQuestionOrGold: 0, unjudged: 0, noAnswer: 0, bytes: 0 };
  for (const [index, row] of table.entries()) {
    const where = `${source} row ${index}`;
    if (!isPlainObject(row)) {
      throw new TypeError(`${where} must be an object, got ${describeValue(row)}`);
    }
    const question = questionOf(row, where);
    if (typeof question === 'string') {
      dropped[question] += 1;
      continue;
    }
    for (const model of EVOUNA_MODELS) {
      const made = answerRow(row, where, model, question);
      if (typeof made === 'string') {
        dropped[made] += 1;
      } else {
        rows.push({ id: `evouna-${source}-${index}-${model}`, source, index, model, ...made });
      }
    }
  }
  return { rows, dropped };
}

/** The case of a row for the `answer-correctness` fixture. */
export function evounaCase(row: EvounaRow, split: Split, mapping: string = MAPPING): RecipeCase {
  const metadata: Metadata = provenance(EVOUNA, {
    group: row.group,
    mapping,
    source: row.source,
    model: row.model,
    row: row.index,
    goldenAnswers: row.golden,
  });
  return {
    evalCase: {
      id: row.id,
      input: { question: row.question },
      expected: { referenceAnswer: row.reference },
      tags: [EVOUNA.id, row.source, row.model, row.label ? 'pass' : 'fail'],
      metadata,
    },
    output: { answer: row.answer },
    label: row.label,
    rationale: row.label
      ? 'The EVOUNA annotators judged the answer correct against the golden answers.'
      : 'The EVOUNA annotators judged the answer incorrect against the golden answers.',
    split,
  };
}

const PER_LABEL: Readonly<Record<Split, number>> = { development: 20, holdout: 100 };

/** Exact quotas: the same count for each question source and system, and for each label. */
export function evounaFixture(
  parsed: EvounaParsed,
  rubric: string,
  rerun?: Rerun<Readonly<Record<Split, number>>>,
): FixtureSpec {
  const perLabel = rerun?.perLabel ?? PER_LABEL;
  const mapping = rerun?.mapping ?? MAPPING;
  const rows = parsed.rows.filter((row) => !rerun?.earlier?.groups.has(row.group));
  const counts = (split: Split) =>
    perStratum({ pass: perLabel[split], fail: perLabel[split] }, STRATA);
  const candidates: Stratified<EvounaRow>[] = rows.map((row) => ({
    id: row.id,
    group: row.group,
    label: inStratum(row.label ? 'pass' : 'fail', `${row.source}-${row.model}`),
    stratum: NO_STRATUM,
    value: row,
  }));
  const picked = selectBalanced({ dataset: EVOUNA.id, recipe: RECIPE, seed: SEED }, candidates, {
    perLabel: { development: counts('development'), holdout: counts('holdout') },
    capPerGroupAndLabel: 1,
  });
  return {
    recipe: RECIPE,
    rubric,
    mapping,
    rules: {
      ...earlierRule(rerun?.earlier),
      redistribution:
        'committed: Apache-2.0 covers the labels; the Natural Questions text is CC BY-SA 3.0 and the notice credits it, and the providers of the answers may set terms',
      language: 'English benchmark',
      files: SOURCES.map((source) => EVOUNA_FILES[source].path),
      label: 'human judge_<model>: true passes and false fails; null is dropped',
      dropped: parsed.dropped,
      reference:
        'golden_answer split at "/", trimmed, without repeats: one answer as it is, else "Any one of these answers is correct: first; second; third"',
      group: 'lowercase whitespace-normalized question',
      cap: 'one item per group, stratum and label',
      strata: 'question source and system, equal counts for every stratum and label',
      perLabel,
      perStratumAndLabel: { development: counts('development'), holdout: counts('holdout') },
      eligible: Object.fromEntries(
        STRATA.map((stratum) => [
          stratum,
          Object.fromEntries(
            [true, false].map((label) => [
              label ? 'pass' : 'fail',
              rows.filter((row) => `${row.source}-${row.model}` === stratum && row.label === label)
                .length,
            ]),
          ),
        ]),
      ),
      limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => evounaCase(value, split, mapping)),
    ),
  };
}

/** Both files of the pinned repository, as the rows that the authors judged. */
export async function evounaParsed(context: BuildContext): Promise<EvounaParsed> {
  const parsed = await Promise.all(
    SOURCES.map(async (source) => {
      const { path, sha256 } = EVOUNA_FILES[source];
      const { file } = await context.download(EVOUNA, path, sha256);
      // The Natural Questions text is in the same file: the manifest lists it under its license too.
      if (source === 'nq') await context.download(EVOUNA_NQ, path, sha256);
      return evounaRows(await readFile(file, 'utf8'), source);
    }),
  );
  const dropped = { improper: 0, noQuestionOrGold: 0, unjudged: 0, noAnswer: 0, bytes: 0 };
  for (const { dropped: part } of parsed) {
    for (const key of Object.keys(dropped) as (keyof typeof dropped)[]) dropped[key] += part[key];
  }
  return { rows: parsed.flatMap(({ rows }) => rows), dropped };
}

export const evounaConverter: Converter = {
  name: 'evouna',
  datasets: [EVOUNA, EVOUNA_NQ],
  async build(context): Promise<FixtureSpec[]> {
    return [evounaFixture(await evounaParsed(context), await shippedRubric(RECIPE))];
  },
};

if (import.meta.main) await runConverter(evounaConverter, process.argv.slice(2));
