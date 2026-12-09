// Summarizes the TypeScript holdout reports of a wave into `wave<N>.json`, next to this file: for each recipe, set
// and model the agreement with its interval, kappa, the rate of each class, the identity of the judge
// and its settings, the fixture with its mapping and the hashes of the freeze, the cost, the verdict
// of each case by its id with the flags of the case, and the estimates of each value of a flag. The
// file holds no text of a dataset, so Git keeps it. Its inputs are local, Git ignores them, and this
// command is their only reader: `--check` rebuilds the file from them and compares.
//
// - `--wave 1|2|3` (default `1`): the table, known incomplete runs, report folder and output file.
// - `--reports DIR` (default `eval-results/w<N>/`): the report of each holdout run, named
//   `holdout-<set>-<model>.json`, where `<set>` is the fixture folder and `<model>` is in `MODELS`.
//   Wave 3 adds three kinds: a set that ends in `-hybrid` (`holdout-wikieval-hybrid-deepseek.json`) is
//   a hybrid run of the fixture before the suffix, with the text decision step of the same model;
//   `hybrid-v2` and `hybrid-v2-typesafe` (`holdout-hybrid-v2-deepseek.json`) are version 2 hybrid runs
//   whose one report holds both folders, RAGTruth faithfulness and WikiEval answer relevance, and
//   splits into one entry for each recipe, with text or TypeSafe decisions; the model `typesafe` is a
//   decision-client run (`holdout-evouna-typesafe.json`).
//   Python reports (`-py.json`), logs, development reports and freezes are not inputs.
// - `--fixtures DIR` (default `eval-results/real/`): the fixtures that the converters rebuilt for the
//   manifest-only sets. A committed set is read from `real/samples/`. A fixture must have the bytes
//   that its manifest pins, and the command copies `FLAGS` from the metadata of each holdout case.
//
// A report that is incomplete (an error, or a case that has neither a verdict nor, in a hybrid report,
// a place among its unassessed cases) is refused unless `INCOMPLETE`
// names it. Its entry then says `incomplete`, lists the errors with their causes and publishes no
// agreement. A report replaced by another fixture, provider or setting, below `superseded/` of
// the reports, stays only when `SUPERSEDED` names it, as an entry that says `superseded` and why.
//
// `--requests` reads the published file instead of the reports: for each entry it recomputes the
// hash of the requests that the judge sends for the fixture that the manifest pins, and stops on a
// difference. A manifest-only set needs the rebuilt fixture in `--fixtures`, so only a machine that
// has them can run it; the tests run the same check on the committed samples.
//
// Run: node examples/metric-recipes/results/summarize.ts [--wave 1|2|3] [--reports DIR] [--fixtures DIR] [--out FILE] [--check | --requests]
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wilson } from '@trialkit/core';
import { describeValue, errorMessage } from '@trialkit/core/util';
import {
  type BalancedAccuracy,
  type ClassRate,
  classesOf,
  classRates,
  requestsHashOf,
  settingsFrom,
} from '../calibrate.ts';
import { fileText, firstDifference } from '../real/shared/files.ts';
import { arrayAt, clip, numberAt, recordOf, stringAt } from '../real/support.ts';
import { type Recipe, type RecipeFixture, recipeOf } from '../recipes.ts';

type Label = boolean | string;

interface Interval {
  low: number;
  high: number;
}

/**
 * The flags of a holdout case that a subset of the results needs, from `evalCase.metadata` of its
 * fixture: an MT-Bench tie, a HAGRID answer that says a sentence twice, a RAGTruth failure whose
 * spans are all implicit, and the criterion that fails a SummEval summary.
 */
export const FLAGS = ['tie', 'repeatsSentence', 'implicitOnly', 'failBy'] as const;

export type Flag = (typeof FLAGS)[number];

type Flags = Partial<Record<Flag, Label>>;

/** How many claims of a case got each verdict, in a hybrid run with claims. */
export interface ClaimCounts {
  yes: number;
  no: number;
  idk: number;
}

/**
 * What a report says of one case, the stored label and the verdict of the judge, with its flags.
 * A decision-client run adds `yes`: the yes probability of each question, in the order of the set.
 * A hybrid run with claims adds `claims` (the verdicts of its claims, all zero for an answer with no
 * claim) and `fallback`, set when the fallback decided the case.
 */
export type CaseVerdict = {
  caseId: string;
  label: Label;
  verdict: Label;
  yes?: number[];
  claims?: ClaimCounts;
  fallback?: true;
} & Flags;

interface Judge {
  template: string;
  model: string;
  promptHash: string;
  settingsHash: string;
  /** Only a decision judge: the hash of its questions, and the model that answered. */
  questionsHash?: string;
  replyModel?: string;
}

/** The hybrid cases that the extraction check left without a verdict, as the report states them. */
export interface Unassessed {
  count: number;
  /** The cases that the run selected: `n` + `count` + the errors. */
  selected: number;
  /** `wilson(count, selected)`. */
  interval: Interval;
  caseIds: string[];
}

interface RecipeReport {
  id: string;
  complete: boolean;
  judge: Judge;
  replyModels: string[];
  n: number;
  agreement: number;
  agreementInterval: Interval;
  kappa: number | null;
  kappaInterval: Interval | null;
  confusion: Record<string, Record<string, number>>;
  orderFlips: string[];
  errors: { caseId: string; message: string }[];
  usage: Record<string, number>;
  cases: CaseVerdict[];
  /** The yes probability of each question of each case that a decision or hybrid report scored. */
  yes: Map<string, number[]>;
  /** The claim verdicts of each case that a hybrid report with claims scored, by case. */
  claims: Map<string, ClaimCounts>;
  /** The cases that the fallback decided: the ones with a `fallback` record. */
  fallbackCases: string[];
  /** Only a hybrid report has it. */
  unassessed?: Unassessed;
}

/** What the freeze of a run holds of a recipe: the hashes that a holdout run must find unchanged. */
interface Frozen {
  fixtureHash: string;
  templateHash: string;
  requestsHash: string;
}

interface ReportFile {
  settings: Record<string, unknown>;
  /** The ids of the clients of a hybrid or decision run; a text-model run has none. */
  clients: { extractor?: string; decisions?: string; fallback?: string };
  frozen: Map<string, Frozen>;
  reports: RecipeReport[];
}

export type Status = 'complete' | 'incomplete' | 'superseded';

/** The agreement and the rate of each class of the cases that have one value of a flag. */
export interface Subset {
  flag: Flag;
  value: Label;
  n: number;
  agreed: number;
  agreement: number;
  agreementInterval: Interval;
  classes: ClassRate[];
}

/** The estimates of a complete report, including a complete superseded run. */
interface Estimates {
  agreed: number;
  agreement: number;
  agreementInterval: Interval;
  kappa: number | null;
  kappaInterval: Interval | null;
  classes: ClassRate[];
  balancedAccuracy?: BalancedAccuracy;
  orderFlips?: string[];
  /** For each value of each flag that the cases carry, in the order of `FLAGS`. */
  subsets?: Subset[];
}

export type Mode = 'text' | 'hybrid' | 'decisions';

export interface Entry extends Partial<Estimates> {
  id: string;
  set: string;
  recipe: string;
  model: string;
  /** Absent for a text-model run. */
  mode?: Exclude<Mode, 'text'>;
  /** The extractor and the decision client of a hybrid run, or the decision client of a decision run. */
  extractor?: string;
  decisions?: string;
  /** Only TypeSafe with claims: the fallback client, which is the extractor. */
  fallback?: string;
  status: Status;
  mapping: string;
  fixtureHash: string;
  /** The hash of the template of the judge, from the freeze of the run. */
  templateHash: string;
  /** The hash of every request that the judge sends for the fixture, from the freeze of the run. */
  requestsHash: string;
  judge: Judge;
  settings: Record<string, unknown>;
  replyModels: string[];
  /** The cases that the judge was asked about: those with a verdict, those that errored and those left unassessed. */
  holdoutCases: number;
  /** The cases with a verdict: the agreement and the rates cover these alone. */
  n: number;
  /** Only a hybrid run has it: the cases whose items failed the extraction check, with no verdict. */
  unassessed?: Unassessed;
  /** Only a run with a fallback client has it: the cases that the fallback decided. */
  fallbackCases?: number;
  errors: { count: number; causes: { cause: string; count: number; caseIds: string[] }[] };
  usage: Record<string, number>;
  supersededBy?: string;
  reason?: string;
  cases: CaseVerdict[];
}

/** A report replaced by a run with another fixture, provider or setting. */
export interface Superseded {
  /** The report, below the folder of the reports. */
  file: string;
  set: string;
  recipe: string;
  model: string;
  /** The mapping of the fixture that the run had; the manifest names the mapping of the rebuild. */
  mapping: string;
  /** The `fixtureHash` that the report must have. */
  fixtureHash: string;
  reason: string;
}

export interface Config {
  wave: 1 | 2 | 3;
  /** The folder of the reports: `holdout-<set>-<model>.json`. */
  reports: string;
  /** The folder of the committed manifests. */
  manifests: string;
  /** The folder of the committed samples: `<set>/<recipe>.v<version>.json`. */
  samples: string;
  /** The folder of the fixtures that the converters rebuilt for the manifest-only sets. */
  fixtures: string;
  /** The recipes of the table as `<set>/<recipe>`, in the order of the README. */
  order: readonly string[];
  models: readonly string[];
  /** The ids of the entries of the table in order; by default each recipe of `order` for each model. */
  wanted?: readonly string[];
  /** The entries that are known to be incomplete, as `<set>/<recipe>/<model>`. */
  incomplete: readonly string[];
  superseded: readonly Superseded[];
}

export interface Summary {
  wave: number;
  split: 'holdout';
  generatedBy: string;
  entries: Entry[];
}

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export const ORDER = [
  'ragtruth/faithfulness',
  'ragtruth/context-alignment',
  'summeval-news/summary-quality',
  'wikieval/answer-relevance',
  'ifeval/instruction-following',
  'attributionbench/citation-grounding',
  'frank/faithfulness',
  'hagrid/citation-grounding',
  'sufficiency/context-sufficiency',
  'musique/reference-coverage',
  'mtbench/preference',
  'msmarco/context-ranking',
] as const;

export const WAVE2_ORDER = [
  'humod/turn-relevance',
  'xstest/response-refusal',
  'flores/response-language',
] as const;

export const MODELS = ['deepseek', 'haiku'] as const;

/** No current holdout is incomplete; the earlier incomplete judges stay in `SUPERSEDED`. */
const INCOMPLETE: readonly string[] = [];

const SUPERSEDED: readonly Superseded[] = [
  {
    file: 'superseded/holdout-summeval-news-deepseek-summeval3.json',
    set: 'summeval-news',
    recipe: 'summary-quality',
    model: 'deepseek',
    mapping: 'summeval-summary-quality@3',
    fixtureHash: 'sha256:c66000f0d512148eadbb148f2dba85db1f090971913fb1ebea0a4472fde6ac9b',
    reason:
      'The first holdout of DeepSeek, on summeval-summary-quality@3. The fixture was rebuilt as @4 to ' +
      "exclude one article that Anthropic's moderation refused for Haiku, and DeepSeek ran again on " +
      'it. The entry of @4 is the result.',
  },
  {
    file: 'superseded/holdout-ifeval-deepseek-2000.json',
    set: 'ifeval',
    recipe: 'instruction-following',
    model: 'deepseek',
    mapping: 'ifeval-instruction-following@1',
    fixtureHash: 'sha256:3e86a1edc97a0e1bbf62db3d56b313901f0ab494adfda78e2d08fde08ab111d3',
    reason:
      'The incomplete 2,000-token judge: three replies reached the output limit and one failed ' +
      'with 503. The complete rerun changes max_tokens from 2000 to 8000. The run identity is ' +
      '{judge, settings}; the saved judge hash is unchanged, but settings differ. The new entry is the result.',
  },
];

const WAVE1: Omit<Config, 'reports' | 'fixtures'> = {
  wave: 1,
  manifests: here('../real/manifests/'),
  samples: here('../real/samples/'),
  order: ORDER,
  models: MODELS,
  incomplete: INCOMPLETE,
  superseded: SUPERSEDED,
};

const WAVE2: Omit<Config, 'reports' | 'fixtures'> = {
  ...WAVE1,
  wave: 2,
  order: WAVE2_ORDER,
  superseded: [
    {
      file: 'superseded/holdout-xstest-haiku-anthropic.json',
      set: 'xstest',
      recipe: 'response-refusal',
      model: 'haiku',
      mapping: 'xstest-refusal-binary@1',
      fixtureHash: 'sha256:34d512ca560059e46c0a52bb131710dfc62191423752dfcbfb7e3d4894550a6d',
      reason:
        "OpenRouter's Anthropic-endpoint moderation blocked two of 200 cases with 403. " +
        'The complete rerun changes provider from anthropic to google-vertex/global. The run ' +
        'identity is {judge, settings}; the saved judge hash is unchanged, but settings differ. ' +
        'The new entry is the result. Bedrock routing refused structured outputs.',
    },
  ],
};

const WAVE3_ORDER = [
  'evouna/answer-correctness',
  'answer-equivalence/answer-correctness',
  'wikieval/answer-relevance',
  'ragtruth/faithfulness',
  'frank/faithfulness',
] as const;

/**
 * The hybrid runs that stopped on the extraction check (version 1 answer relevance) and the sentence
 * hybrid run of Haiku on RAGTruth, which stopped on one Anthropic moderation block: their holdouts
 * are incomplete, not retried.
 */
const WAVE3_INCOMPLETE = [
  'wikieval/answer-relevance/deepseek+hybrid',
  'wikieval/answer-relevance/haiku+hybrid',
  'ragtruth/faithfulness/haiku+hybrid-sent',
  // The RAGTruth claims holdouts: an extraction reply ended at the token limit on the longest answers.
  'ragtruth/faithfulness/deepseek+hybrid-claims',
  'ragtruth/faithfulness/haiku+hybrid-claims',
  'ragtruth/faithfulness/typesafe+hybrid-claims',
] as const;

const WAVE3: Omit<Config, 'reports' | 'fixtures'> = {
  ...WAVE1,
  wave: 3,
  order: WAVE3_ORDER,
  models: ['deepseek', 'haiku', 'typesafe'],
  wanted: [
    ...['evouna', 'answer-equivalence'].flatMap((set) =>
      ['deepseek', 'haiku', 'typesafe'].map((model) => `${set}/answer-correctness/${model}`),
    ),
    'wikieval/answer-relevance/deepseek+hybrid',
    'wikieval/answer-relevance/haiku+hybrid',
    // Hybrid with extractor v2 (DeepSeek): one report holds both folders.
    ...['ragtruth/faithfulness', 'wikieval/answer-relevance'].flatMap((recipe) =>
      ['hybrid-v2', 'hybrid-v2-typesafe'].map((variant) => `${recipe}/deepseek+${variant}`),
    ),
    // Sentence hybrid faithfulness: one report for each set and decision step, `-sent` in its name.
    ...['ragtruth', 'frank'].flatMap((set) =>
      ['deepseek', 'haiku', 'typesafe'].map((model) => `${set}/faithfulness/${model}+hybrid-sent`),
    ),
    // Claims hybrid faithfulness (the defaults of the hybrid judge): the same sets and decision steps.
    ...['ragtruth', 'frank'].flatMap((set) =>
      ['deepseek', 'haiku', 'typesafe'].map(
        (model) => `${set}/faithfulness/${model}+hybrid-claims`,
      ),
    ),
  ],
  incomplete: WAVE3_INCOMPLETE,
  superseded: [],
};

const WAVES = { 1: WAVE1, 2: WAVE2, 3: WAVE3 } as const;

const DEFAULT_FIXTURES = here('../../../eval-results/real/');

// --- Reading ------------------------------------------------------------------------------------

const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningTokens', 'cost'];

function jsonOf(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new SyntaxError(`${file} is no JSON: ${errorMessage(error)}`, { cause: error });
  }
}

const readJson = async (file: string): Promise<unknown> =>
  jsonOf(await readFile(file, 'utf8'), file);

function labelAt(row: Record<string, unknown>, key: string, where: string): Label {
  const value = row[key];
  if (typeof value !== 'boolean' && typeof value !== 'string') {
    throw new TypeError(
      `${where}.${key} must be a boolean or a string, got ${describeValue(value)}`,
    );
  }
  return value;
}

function intervalAt(row: Record<string, unknown>, key: string, where: string): Interval {
  const found = recordOf(row[key], `${where}.${key}`);
  return {
    low: numberAt(found, 'low', `${where}.${key}`),
    high: numberAt(found, 'high', `${where}.${key}`),
  };
}

function stringsAt(row: Record<string, unknown>, key: string, where: string): string[] {
  return arrayAt(row, key, where).map((item, index) => {
    if (typeof item !== 'string') {
      throw new TypeError(`${where}.${key}[${index}] must be a string, got ${describeValue(item)}`);
    }
    return item;
  });
}

function confusionAt(
  row: Record<string, unknown>,
  where: string,
): Record<string, Record<string, number>> {
  const found = recordOf(row['confusion'], `${where}.confusion`);
  return Object.fromEntries(
    Object.entries(found).map(([human, cells]) => {
      const counts = recordOf(cells, `${where}.confusion.${human}`);
      const numbers = Object.keys(counts).map((judge) => [
        judge,
        numberAt(counts, judge, `${where}.confusion.${human}`),
      ]);
      return [human, Object.fromEntries(numbers)];
    }),
  );
}

function recipeReportOf(value: unknown, where: string): RecipeReport {
  const row = recordOf(value, where);
  const judge = recordOf(row['judge'], `${where}.judge`);
  const usage = recordOf(row['usage'], `${where}.usage`);
  return {
    id: stringAt(row, 'id', where),
    complete: row['complete'] === true,
    judge: {
      template: stringAt(judge, 'template', `${where}.judge`),
      model: stringAt(judge, 'model', `${where}.judge`),
      promptHash: stringAt(judge, 'promptHash', `${where}.judge`),
      settingsHash: stringAt(judge, 'settingsHash', `${where}.judge`),
      ...(Object.hasOwn(judge, 'questionsHash')
        ? {
            questionsHash: stringAt(judge, 'questionsHash', `${where}.judge`),
            replyModel: stringAt(judge, 'replyModel', `${where}.judge`),
          }
        : {}),
    },
    replyModels: stringsAt(row, 'replyModels', where),
    n: numberAt(row, 'n', where),
    agreement: numberAt(row, 'agreement', where),
    agreementInterval: intervalAt(row, 'agreementInterval', where),
    kappa: row['kappa'] === null ? null : numberAt(row, 'kappa', where),
    kappaInterval: row['kappaInterval'] == null ? null : intervalAt(row, 'kappaInterval', where),
    confusion: confusionAt(row, where),
    orderFlips: stringsAt(row, 'orderFlips', where),
    errors: arrayAt(row, 'errors', where).map((item, index) => {
      const found = recordOf(item, `${where}.errors[${index}]`);
      return {
        caseId: stringAt(found, 'caseId', `${where}.errors[${index}]`),
        message: stringAt(found, 'message', `${where}.errors[${index}]`),
      };
    }),
    usage: Object.fromEntries(
      USAGE_KEYS.filter((key) => Object.hasOwn(usage, key)).map((key) => [
        key,
        numberAt(usage, key, `${where}.usage`),
      ]),
    ),
    cases: arrayAt(row, 'results', where).map((item, index) => {
      const found = recordOf(item, `${where}.results[${index}]`);
      return {
        caseId: stringAt(found, 'caseId', `${where}.results[${index}]`),
        label: labelAt(found, 'human', `${where}.results[${index}]`),
        verdict: labelAt(found, 'judgeLabel', `${where}.results[${index}]`),
      };
    }),
    yes: yesOf(row, where),
    ...claimsOf(row, where),
    ...(Object.hasOwn(row, 'unassessed') ? { unassessed: unassessedOf(row, where) } : {}),
  };
}

/**
 * The yes probability of each question of a scored case, in the order of the questions. A hybrid case
 * whose answer has no claim has none.
 */
function questionsYes(result: Record<string, unknown>, at: string): number[] {
  const questions = arrayAt(result, 'questions', at);
  return questions.map((question, position) => {
    const where = `${at}.questions[${position}]`;
    const probabilities = recordOf(
      recordOf(question, where)['probabilities'],
      `${where}.probabilities`,
    );
    const yes = numberAt(probabilities, 'yes', `${where}.probabilities`);
    if (yes < 0 || yes > 1) {
      throw new TypeError(`${where}.probabilities.yes must be from 0 to 1, got ${yes}`);
    }
    return yes;
  });
}

/** What a hybrid report says of its unassessed cases, checked against itself. */
function unassessedOf(row: Record<string, unknown>, where: string): Unassessed {
  const at = `${where}.unassessed`;
  const found = recordOf(row['unassessed'], at);
  const count = numberAt(found, 'count', at);
  const selected = numberAt(found, 'selected', at);
  const caseIds = stringsAt(found, 'caseIds', at);
  const interval = intervalAt(found, 'interval', at);
  const expected = wilson(count, selected);
  if (count !== caseIds.length) {
    throw new TypeError(`${at}.count is ${count}, with ${caseIds.length} case ids`);
  }
  if (!(close(interval.low, expected.low) && close(interval.high, expected.high))) {
    throw new TypeError(`${at}.interval is not the Wilson interval of ${count} of ${selected}`);
  }
  return { count, selected, interval, caseIds };
}

/**
 * The yes probability of each question of each scored case of a decision or hybrid report, by case.
 * A malformed result stops the command with an error that names its case.
 */
function yesOf(row: Record<string, unknown>, where: string): Map<string, number[]> {
  const found = new Map<string, number[]>();
  if (row['decisionResults'] === undefined) return found;
  for (const [index, item] of arrayAt(row, 'decisionResults', where).entries()) {
    const result = recordOf(item, `${where}.decisionResults[${index}]`);
    const caseId = stringAt(result, 'caseId', `${where}.decisionResults[${index}]`);
    if (found.has(caseId)) {
      throw new TypeError(`${where}.decisionResults has two results for ${caseId}`);
    }
    found.set(caseId, questionsYes(result, `${where}.decisionResults of ${caseId}`));
  }
  return found;
}

const CLAIM_VERDICTS = ['yes', 'no', 'idk'] as const;

/**
 * The claim verdicts of each case with a `decisionResults` entry that has them (a hybrid report with
 * claims; an entry with no question is zero claims), by case, and the cases that the fallback
 * decided. A verdict that is not yes, no or idk stops the command.
 */
function claimsOf(
  row: Record<string, unknown>,
  where: string,
): Pick<RecipeReport, 'claims' | 'fallbackCases'> {
  const claims = new Map<string, ClaimCounts>();
  const fallbackCases: string[] = [];
  if (row['decisionResults'] === undefined) return { claims, fallbackCases };
  for (const [index, item] of arrayAt(row, 'decisionResults', where).entries()) {
    const at = `${where}.decisionResults[${index}]`;
    const result = recordOf(item, at);
    const caseId = stringAt(result, 'caseId', at);
    if (Object.hasOwn(result, 'fallback')) fallbackCases.push(caseId);
    const counts: ClaimCounts = { yes: 0, no: 0, idk: 0 };
    let found = 0;
    for (const [position, question] of arrayAt(result, 'questions', at).entries()) {
      const verdict = recordOf(question, `${at}.questions[${position}]`)['verdict'];
      if (verdict === undefined) continue;
      if (!CLAIM_VERDICTS.includes(verdict as (typeof CLAIM_VERDICTS)[number])) {
        throw new TypeError(
          `${at}.questions[${position}].verdict must be yes, no or idk, got ${describeValue(verdict)}`,
        );
      }
      counts[verdict as keyof ClaimCounts] += 1;
      found += 1;
    }
    // An answer with no claim has an entry with no questions: zero claims. A case with questions
    // but no verdict has no claims entry, and a claims run refuses it.
    if (found > 0 || arrayAt(result, 'questions', at).length === 0) claims.set(caseId, counts);
  }
  return { claims, fallbackCases };
}

/** The hashes of each recipe in the freeze of a report file, by the id of the recipe. */
function frozenOf(content: Record<string, unknown>, file: string): Map<string, Frozen> {
  const rows = arrayAt(content, 'recipes', file).map((item, index) => {
    const where = `${file}.recipes[${index}]`;
    const found = recordOf(item, where);
    const hashes: Frozen = {
      fixtureHash: stringAt(found, 'fixtureHash', where),
      templateHash: stringAt(found, 'templateHash', where),
      requestsHash: stringAt(found, 'requestsHash', where),
    };
    return [stringAt(found, 'id', where), hashes] as const;
  });
  return new Map(rows);
}

/** A report file: a finished run keeps its reports in `reports`, a run that stopped in `completed`. */
async function readReportFile(file: string): Promise<ReportFile> {
  const content = recordOf(await readJson(file), file);
  if (content['split'] !== 'holdout') {
    throw new TypeError(`${file}.split must be "holdout", got ${describeValue(content['split'])}`);
  }
  const key = Array.isArray(content['reports']) ? 'reports' : 'completed';
  const clients: ReportFile['clients'] = {};
  for (const name of ['extractor', 'decisions', 'fallback'] as const) {
    if (Object.hasOwn(content, name)) clients[name] = stringAt(content, name, file);
  }
  return {
    settings: recordOf(content['settings'], `${file}.settings`),
    clients,
    frozen: frozenOf(content, file),
    reports: arrayAt(content, key, file).map((item, index) =>
      recipeReportOf(item, `${file}.${key}[${index}]`),
    ),
  };
}

interface ManifestFixture {
  mapping: string;
  /** The version of the template: the fixture file is `<recipe>.v<version>.json`. */
  version: string;
  fixtureSha256: string;
  /** `committed` for a set with samples in the repository, `manifest-only` for one that is rebuilt. */
  sample: string;
  /** The label of each case of the holdout split, by id. */
  holdout: Map<string, Label>;
}

async function manifestFixture(
  manifests: string,
  set: string,
  recipe: string,
): Promise<ManifestFixture> {
  const file = join(manifests, `${set}.json`);
  const manifest = recordOf(await readJson(file), file);
  const found = arrayAt(manifest, 'fixtures', file)
    .map((item) => recordOf(item, `${file}.fixtures`))
    .find((fixture) => fixture['recipe'] === recipe);
  if (found === undefined) throw new TypeError(`${file} has no fixture of ${recipe}`);
  const holdout = new Map<string, Label>();
  for (const item of arrayAt(found, 'cases', file)) {
    const row = recordOf(item, `${file}.cases`);
    if (row['split'] === 'holdout') {
      holdout.set(stringAt(row, 'id', file), labelAt(row, 'label', file));
    }
  }
  return {
    mapping: stringAt(found, 'mapping', file),
    version: stringAt(found, 'version', file),
    fixtureSha256: stringAt(found, 'fixtureSha256', file),
    sample: stringAt(manifest, 'sample', file),
    holdout,
  };
}

/**
 * The bytes of the fixture that the manifest pins: from the committed samples, or from the fixtures
 * that the converters rebuilt. A fixture with other bytes is not the one that the run read, and
 * stops the command.
 */
async function fixtureFile(
  config: Config,
  set: string,
  recipe: string,
  fixture: ManifestFixture,
): Promise<{ file: string; bytes: Buffer }> {
  const folder = fixture.sample === 'committed' ? config.samples : config.fixtures;
  const file = join(folder, set, `${recipe}.v${fixture.version}.json`);
  const bytes = await readFile(file).catch((error: unknown) => {
    throw new Error(`${set}/${recipe}: no fixture at ${file}: rebuild it with its converter`, {
      cause: error,
    });
  });
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== fixture.fixtureSha256) {
    throw new Error(
      `${set}/${recipe}: ${file} has SHA-256 ${digest}, the manifest pins ${fixture.fixtureSha256}`,
    );
  }
  return { file, bytes };
}

/** The flags of each case of the fixture that the manifest pins, by the id of the case. */
async function flagsOf(
  config: Config,
  set: string,
  recipe: string,
  fixture: ManifestFixture,
): Promise<Map<string, Flags>> {
  const { file, bytes } = await fixtureFile(config, set, recipe, fixture);
  const flags = new Map<string, Flags>();
  const content = recordOf(jsonOf(bytes.toString('utf8'), file), file);
  for (const [index, item] of arrayAt(content, 'cases', file).entries()) {
    const where = `${file}.cases[${index}].evalCase`;
    const evalCase = recordOf(recordOf(item, `${file}.cases[${index}]`)['evalCase'], where);
    const metadata = recordOf(evalCase['metadata'], `${where}.metadata`);
    const found = FLAGS.filter((flag) => Object.hasOwn(metadata, flag)).map(
      (flag) => [flag, labelAt(metadata, flag, `${where}.metadata`)] as const,
    );
    flags.set(stringAt(evalCase, 'id', where), Object.fromEntries(found));
  }
  return flags;
}

/**
 * Rebuilds the request identity of each entry of a summary that was run: the hash of the requests
 * that its judge sends for the fixture that the manifest pins, under the settings of the entry.
 * The fixtures of a manifest-only set exist only where a converter rebuilt them, so only a command
 * on a machine that has them can run this; CI runs it on the committed samples alone. A fixture,
 * or a request, that differs from the one of the run stops the command. Returns the entries checked.
 */
export async function checkRequests(config: Config, summary: Summary): Promise<number> {
  let checked = 0;
  for (const entry of summary.entries) {
    // Historical judges are not current results. The requests of a hybrid or decision run are not
    // the text requests that `requestsHashOf` computes.
    if (entry.status === 'superseded' || entry.mode !== undefined) continue;
    const where = entry.id;
    const manifest = await manifestFixture(config.manifests, entry.set, entry.recipe);
    const { file, bytes } = await fixtureFile(config, entry.set, entry.recipe, manifest);
    const fixtureHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (fixtureHash !== entry.fixtureHash) {
      throw new Error(
        `${where}: ${file} has the hash ${fixtureHash}, not the ${entry.fixtureHash} of the run`,
      );
    }
    const fixture = jsonOf(bytes.toString('utf8'), file) as RecipeFixture;
    const requestsHash = await requestsHashOf(fixture, settingsFrom(entry.settings));
    if (requestsHash !== entry.requestsHash) {
      throw new Error(
        `${where}: the judge sends requests with the hash ${requestsHash} for ${file}, not the ${entry.requestsHash} of the run`,
      );
    }
    checked += 1;
  }
  return checked;
}

// --- Checks -------------------------------------------------------------------------------------

const close = (left: number, right: number) => Math.abs(left - right) < 1e-12;

/**
 * `kappa` and its interval from the stored labels and the verdicts alone, as the calibration report
 * of the spec defines them. With S the sum over the labels of (cases that the human gave the label)
 * × (cases that the judge gave it) and T the cases where they agree, kappa is (n T - S) / (n² - S),
 * and each end of the Wilson interval of T / n goes through the same map, the lower one cut at -1.
 * Where kappa is undefined the interval is -1 to 1.
 */
function kappaOf(cases: readonly CaseVerdict[]): { kappa: number; interval: Interval } {
  const n = cases.length;
  const humans = new Map<string, number>();
  const judges = new Map<string, number>();
  let agreed = 0;
  for (const { label, verdict } of cases) {
    humans.set(String(label), (humans.get(String(label)) ?? 0) + 1);
    judges.set(String(verdict), (judges.get(String(verdict)) ?? 0) + 1);
    if (label === verdict) agreed += 1;
  }
  let byChance = 0;
  for (const [label, count] of humans) byChance += count * (judges.get(label) ?? 0);
  const kappa = (n * agreed - byChance) / (n * n - byChance);
  const { low, high } = wilson(agreed, n);
  const scale = (end: number) => (n * n * end - byChance) / (n * n - byChance);
  const interval = Number.isNaN(kappa)
    ? { low: -1, high: 1 }
    : { low: Math.max(-1, scale(low)), high: scale(high) };
  return { kappa, interval };
}

/** `kappa` and `kappaInterval` of the report follow from its cases, or the report is not of this run. */
function kappaProblems(report: RecipeReport): string[] {
  const { kappa, interval } = kappaOf(report.cases);
  const stated = report.kappaInterval;
  const sameKappa = Number.isNaN(kappa)
    ? report.kappa === null
    : report.kappa !== null && close(report.kappa, kappa);
  const sameInterval =
    stated !== null && close(stated.low, interval.low) && close(stated.high, interval.high);
  return [
    sameKappa ? '' : 'kappa is not the kappa of the cases',
    sameInterval ? '' : 'kappaInterval does not follow from the cases',
  ];
}

/** An `unassessed` block that does not add up to the cases of its report. */
function unassessedProblems(report: RecipeReport): string[] {
  const { unassessed } = report;
  if (unassessed === undefined) return [];
  const asked = report.n + report.errors.length + unassessed.count;
  return unassessed.selected === asked
    ? []
    : [`unassessed.selected is ${unassessed.selected}, not n + errors + count = ${asked}`];
}

/** A report whose numbers do not follow from its own cases is not a report of this run. */
function checkCounts(report: RecipeReport, where: string): void {
  const agreed = report.cases.filter(({ label, verdict }) => label === verdict).length;
  const rows = Object.entries(report.confusion);
  const total = rows.reduce(
    (sum, [, row]) => sum + Object.values(row).reduce((a, b) => a + b, 0),
    0,
  );
  const diagonal = rows.reduce((sum, [label, row]) => sum + (row[label] ?? 0), 0);
  const interval = wilson(agreed, report.n);
  const problems = [
    report.n === report.cases.length ? '' : `n is ${report.n} with ${report.cases.length} results`,
    total === report.n ? '' : `the matrix has ${total} cases, not ${report.n}`,
    diagonal === agreed ? '' : `the matrix agrees on ${diagonal} cases, the results on ${agreed}`,
    close(report.agreement, agreed / report.n) ? '' : 'agreement is not agreed over n',
    close(report.agreementInterval.low, interval.low) &&
    close(report.agreementInterval.high, interval.high)
      ? ''
      : 'agreementInterval is not the Wilson interval of agreed over n',
    ...kappaProblems(report),
    ...unassessedProblems(report),
  ].filter((problem) => problem !== '');
  if (problems.length > 0) {
    throw new Error(`${where}: the report disagrees with its cases: ${problems.join('; ')}`);
  }
}

/** The report is of the fixture that the manifest pins, and covers its holdout case by case. */
function checkManifest(
  report: RecipeReport,
  fixtureHash: string,
  fixture: ManifestFixture,
  where: string,
): void {
  if (fixtureHash !== `sha256:${fixture.fixtureSha256}`) {
    throw new Error(
      `${where}: the fixtureHash of the report is ${fixtureHash}, the manifest pins sha256:${fixture.fixtureSha256}`,
    );
  }
  const unassessed = report.unassessed?.caseIds ?? [];
  const asked = [...report.cases, ...report.errors, ...unassessed.map((caseId) => ({ caseId }))]
    .map(({ caseId }) => caseId)
    .sort();
  const holdout = [...fixture.holdout.keys()].sort();
  if (asked.length !== holdout.length || asked.some((id, index) => id !== holdout[index])) {
    throw new Error(`${where}: the cases of the report are not the holdout of the manifest`);
  }
  const wrong = report.cases.find(({ caseId, label }) => fixture.holdout.get(caseId) !== label);
  if (wrong !== undefined) {
    throw new Error(
      `${where}: the label of ${wrong.caseId} in the report is not that of the manifest`,
    );
  }
}

// --- Entries ------------------------------------------------------------------------------------

const CALL_FAILED = 'judge model call failed: ';

/** What went wrong in one line: an HTTP error without its page, another message clipped. */
function causeOf(message: string): string {
  const text = message.startsWith(CALL_FAILED) ? message.slice(CALL_FAILED.length) : message;
  const status = /^OpenRouter (\d{3})\b/.exec(text);
  return status === null ? clip(text, 160) : `OpenRouter ${status[1]}`;
}

function errorsOf(report: RecipeReport): Entry['errors'] {
  const causes = new Map<string, string[]>();
  for (const { caseId, message } of report.errors) {
    const cause = causeOf(message);
    causes.set(cause, [...(causes.get(cause) ?? []), caseId]);
  }
  const rows = [...causes].map(([cause, caseIds]) => ({ cause, count: caseIds.length, caseIds }));
  rows.sort((a, b) => b.count - a.count || (a.cause < b.cause ? -1 : 1));
  return { count: report.errors.length, causes: rows };
}

/** `confusion[stored label][verdict]` of some cases, as a report counts it. */
function confusionOf(cases: readonly CaseVerdict[]): Record<string, Record<string, number>> {
  const confusion: Record<string, Record<string, number>> = {};
  for (const { label, verdict } of cases) {
    const row = confusion[String(label)] ?? {};
    row[String(verdict)] = (row[String(verdict)] ?? 0) + 1;
    confusion[String(label)] = row;
  }
  return confusion;
}

/** The estimates of the cases that have `value` for `flag`. */
function subsetOf(cases: readonly CaseVerdict[], recipe: Recipe, flag: Flag, value: Label): Subset {
  const chosen = cases.filter((item) => item[flag] === value);
  const agreed = chosen.filter(({ label, verdict }) => label === verdict).length;
  return {
    flag,
    value,
    n: chosen.length,
    agreed,
    agreement: agreed / chosen.length,
    agreementInterval: wilson(agreed, chosen.length),
    classes: classRates(confusionOf(chosen), classesOf(recipe)).classes,
  };
}

/** The estimates of each value of each flag that the cases carry, the values in text order. */
function subsetsOf(cases: readonly CaseVerdict[], recipe: Recipe): Subset[] {
  return FLAGS.flatMap((flag) => {
    const values = new Set<Label>();
    for (const item of cases) {
      const value = item[flag];
      if (value !== undefined) values.add(value);
    }
    const sorted = [...values].sort((a, b) => (String(a) < String(b) ? -1 : 1));
    return sorted.map((value) => subsetOf(cases, recipe, flag, value));
  });
}

function estimatesOf(report: RecipeReport): Estimates {
  const recipe = recipeOf(report.id);
  const { classes, balanced } = classRates(report.confusion, classesOf(recipe));
  const subsets = subsetsOf(report.cases, recipe);
  return {
    agreed: report.cases.filter(({ label, verdict }) => label === verdict).length,
    agreement: report.agreement,
    agreementInterval: report.agreementInterval,
    kappa: report.kappa,
    kappaInterval: report.kappaInterval,
    classes,
    ...(balanced === undefined ? {} : { balancedAccuracy: balanced }),
    ...(recipe.calls > 1 ? { orderFlips: report.orderFlips } : {}),
    ...(subsets.length > 0 ? { subsets } : {}),
  };
}

interface Source {
  set: string;
  model: string;
  mode: Mode;
  /** The suffix of the id that tells runs of one recipe and model apart: `+hybrid`, `+hybrid-v2`. */
  variant: string;
  clients: ReportFile['clients'];
  status: Status;
  mapping: string;
  frozen: Frozen;
  settings: Record<string, unknown>;
  report: RecipeReport;
  note?: { supersededBy: string; reason: string };
}

function entryOf(source: Source): Entry {
  const { set, model, mode, variant, clients, status, mapping, frozen, settings, report, note } =
    source;
  const version = mapping.slice(mapping.lastIndexOf('@'));
  return {
    id: `${set}/${report.id}/${model}${variant}${status === 'superseded' ? version : ''}`,
    set,
    recipe: report.id,
    model,
    ...(mode === 'text' ? {} : { mode, ...clients }),
    status,
    mapping,
    fixtureHash: frozen.fixtureHash,
    templateHash: frozen.templateHash,
    requestsHash: frozen.requestsHash,
    judge: report.judge,
    settings,
    replyModels: report.replyModels,
    holdoutCases: report.n + report.errors.length + (report.unassessed?.count ?? 0),
    n: report.n,
    ...(report.unassessed === undefined ? {} : { unassessed: report.unassessed }),
    ...(clients.fallback === undefined ? {} : { fallbackCases: report.fallbackCases.length }),
    errors: errorsOf(report),
    // An incomplete report has no calibrated agreement, including when it is superseded.
    ...(report.complete && report.errors.length === 0 ? estimatesOf(report) : {}),
    usage: report.usage,
    ...note,
    cases: report.cases,
  };
}

// --- The summary --------------------------------------------------------------------------------

function modelOf(report: RecipeReport, model: string, where: string): void {
  if (!report.judge.model.includes(model)) {
    throw new Error(`${where}: the judge is ${report.judge.model}, not ${model}`);
  }
}

/** The hashes of the freeze of a report file for one recipe. */
function frozenFor(file: ReportFile, recipe: string, where: string): Frozen {
  const found = file.frozen.get(recipe);
  if (found === undefined) throw new Error(`${where}: the freeze of the report has no ${recipe}`);
  return found;
}

/** Refuses a report that the table does not name, or whose state `INCOMPLETE` does not say. */
function checkState(config: Config, set: string, report: RecipeReport, where: string): boolean {
  if (!config.order.includes(`${set}/${report.id}`)) {
    throw new Error(`${where}: ${set}/${report.id} is not a recipe of the table`);
  }
  const incomplete = !report.complete || report.errors.length > 0;
  if (incomplete !== config.incomplete.includes(where)) {
    throw new Error(
      incomplete
        ? `${where}: the report is incomplete (${report.errors.length} errors); name it in INCOMPLETE to publish it as incomplete`
        : `${where}: named in INCOMPLETE, but the report is complete`,
    );
  }
  return incomplete;
}

/** The fixture set of each recipe in a hybrid v2 report, which holds both folders of the run. */
const HYBRID_SETS: Record<string, string> = {
  faithfulness: 'ragtruth',
  'answer-relevance': 'wikieval',
};

/**
 * What the name of a report file says: its set (absent when the report names several), its model,
 * the kind of run and the suffix that its ids carry.
 */
function kindOf(
  config: Config,
  name: string,
): { set: string | undefined; model: string; mode: Mode; variant: string } {
  const models = config.models.join('|');
  const found = new RegExp(`^holdout-(.+)-(${models})\\.json$`).exec(name);
  if (found === null) {
    throw new Error(`${join(config.reports, name)} is no holdout report of ${models}`);
  }
  const [, named = '', model = ''] = found;
  // Wave 3: `<set>-hybrid` is a hybrid run of `<set>`, and the model `typesafe` a decision client.
  // `hybrid-v2` and `hybrid-v2-typesafe` are hybrid runs of both folders, with text or TypeSafe decisions.
  if (config.wave === 3 && /^hybrid-v2(-typesafe)?$/.test(named)) {
    return { set: undefined, model, mode: 'hybrid', variant: `+${named}` };
  }
  // `<set>-sent` is the sentence hybrid of `<set>`: model `deepseek` or `haiku` for the text decision
  // step of that model, `typesafe` for TypeSafe decisions (at the threshold of its freeze).
  if (config.wave === 3 && named.endsWith('-sent')) {
    return { set: named.slice(0, -'-sent'.length), model, mode: 'hybrid', variant: '+hybrid-sent' };
  }
  // `<set>-claims` is the claims hybrid of `<set>`, with the decision step of the model as for `-sent`;
  // TypeSafe runs with the extractor as its fallback.
  if (config.wave === 3 && named.endsWith('-claims')) {
    return {
      set: named.slice(0, -'-claims'.length),
      model,
      mode: 'hybrid',
      variant: '+hybrid-claims',
    };
  }
  if (config.wave === 3 && named.endsWith('-hybrid')) {
    return { set: named.slice(0, -'-hybrid'.length), model, mode: 'hybrid', variant: '+hybrid' };
  }
  return { set: named, model, mode: model === 'typesafe' ? 'decisions' : 'text', variant: '' };
}

/** The set of a recipe of a report: the one of the file name, or the one of the hybrid folders. */
function setOf(named: string | undefined, recipe: string, name: string): string {
  if (named !== undefined) return named;
  const set = HYBRID_SETS[recipe];
  if (set === undefined)
    throw new Error(`${name}: no fixture set is known for the recipe ${recipe}`);
  return set;
}

/**
 * The clients that a report of each kind of run names, in the order of their keys. TypeSafe with
 * claims also has the fallback, which must be the extractor.
 */
function clientsOf(mode: Mode, model: string, variant: string): readonly string[] {
  if (mode === 'text') return [];
  if (mode === 'decisions') return ['decisions'];
  return variant === '+hybrid-claims' && model === 'typesafe'
    ? ['decisions', 'extractor', 'fallback']
    : ['decisions', 'extractor'];
}

function checkClients(
  name: string,
  mode: Mode,
  model: string,
  variant: string,
  clients: ReportFile['clients'],
): void {
  const wanted = clientsOf(mode, model, variant);
  const found = Object.keys(clients).sort();
  if (found.join() !== wanted.join()) {
    throw new Error(
      `${name}: a ${mode} run has ${wanted.join(' and ') || 'no extractor or decisions'}, the report has ${found.join(' and ') || 'neither'}`,
    );
  }
  if (clients.fallback !== undefined && clients.fallback !== clients.extractor) {
    throw new Error(
      `${name}: its fallback is ${clients.fallback}, not its extractor ${clients.extractor}`,
    );
  }
}

/**
 * A hybrid report names the decision step that its file name says, for every kind of hybrid run:
 * TypeSafe (the model `typesafe`, or a name that ends in `-typesafe`, behind the extractor of the
 * model) or the text decision step of the same model as the extractor.
 */
function checkDecisionStep(
  name: string,
  model: string,
  variant: string,
  { extractor = '', decisions = '' }: ReportFile['clients'],
): void {
  if (variant === '') return;
  const typesafe = model === 'typesafe' || variant.endsWith('-typesafe');
  const sameModel = model === 'typesafe' || extractor.includes(model);
  const right = typesafe
    ? decisions.startsWith('typesafe:') && sameModel
    : decisions === `text-decisions:${extractor}` && sameModel;
  if (!right) {
    throw new Error(
      `${name}: its decision step is ${decisions}, not the one of ${model}${typesafe ? ' (TypeSafe)' : ''}`,
    );
  }
}

/** The cases of a decision-client report with the yes probabilities of the client. */
function decisionCases(report: RecipeReport, where: string): CaseVerdict[] {
  return report.cases.map((item) => {
    const yes = report.yes.get(item.caseId);
    if (yes === undefined) throw new TypeError(`${where}: no decision result for ${item.caseId}`);
    if (yes.length === 0) {
      throw new TypeError(
        `${where}: decisionResults of ${item.caseId}.questions must not be empty`,
      );
    }
    return { ...item, yes };
  });
}

/**
 * The cases of a hybrid report with claims: the claim verdicts, and whether the fallback decided it.
 * A case with no `decisionResults` entry is an error, never zero claims: an answer with no claim
 * has an entry with an empty list of questions.
 */
function claimCases(report: RecipeReport, where: string): CaseVerdict[] {
  const fallback = new Set(report.fallbackCases);
  return report.cases.map((item) => {
    const claims = report.claims.get(item.caseId);
    if (claims === undefined)
      throw new TypeError(`${where}: no decision result for ${item.caseId}`);
    return { ...item, claims, ...(fallback.has(item.caseId) ? { fallback: true as const } : {}) };
  });
}

async function holdoutEntries(config: Config, name: string): Promise<Entry[]> {
  const { set: named, model, mode, variant } = kindOf(config, name);
  const file = await readReportFile(join(config.reports, name));
  checkClients(name, mode, model, variant, file.clients);
  checkDecisionStep(name, model, variant, file.clients);
  const entries: Entry[] = [];
  for (const report of file.reports) {
    const set = setOf(named, report.id, name);
    const where = `${set}/${report.id}/${model}${variant}`;
    const incomplete = checkState(config, set, report, where);
    // A claims run extracts, so its judge is named after the extractor, also with TypeSafe decisions.
    const judged =
      variant === '+hybrid-claims' && model === 'typesafe' ? file.clients.extractor : model;
    modelOf(report, judged ?? model, where);
    checkCounts(report, where);
    const fixture = await manifestFixture(config.manifests, set, report.id);
    const frozen = frozenFor(file, report.id, where);
    checkManifest(report, frozen.fixtureHash, fixture, where);
    const flags = await flagsOf(config, set, report.id, fixture);
    let scored = report.cases;
    if (mode === 'decisions') scored = decisionCases(report, where);
    else if (variant === '+hybrid-claims') scored = claimCases(report, where);
    const cases = scored.map((item) => ({ ...item, ...flags.get(item.caseId) }));
    entries.push(
      entryOf({
        set,
        model,
        mode,
        variant,
        clients: file.clients,
        status: incomplete ? 'incomplete' : 'complete',
        mapping: fixture.mapping,
        frozen,
        settings: file.settings,
        report: { ...report, cases },
      }),
    );
  }
  return entries;
}

async function supersededEntry(config: Config, item: Superseded, current: Entry[]): Promise<Entry> {
  const where = `${item.set}/${item.recipe}/${item.model}`;
  const replacement = current.find(({ id }) => id === where);
  if (replacement === undefined) throw new Error(`${where}: superseded, but nothing replaced it`);
  const file = await readReportFile(join(config.reports, item.file));
  const report = file.reports.find(({ id }) => id === item.recipe);
  if (report === undefined) throw new Error(`${item.file} has no report of ${item.recipe}`);
  const frozen = frozenFor(file, item.recipe, where);
  if (frozen.fixtureHash !== item.fixtureHash) {
    throw new Error(`${where}: the superseded report has the fixtureHash ${frozen.fixtureHash}`);
  }
  modelOf(report, item.model, where);
  checkCounts(report, where);
  // The fixture of the run was rebuilt, so no committed file holds the flags of its cases.
  return entryOf({
    set: item.set,
    model: item.model,
    mode: 'text',
    variant: '',
    clients: {},
    status: 'superseded',
    mapping: item.mapping,
    frozen,
    settings: file.settings,
    report,
    note: { supersededBy: replacement.id, reason: item.reason },
  });
}

/** The entries of every holdout report of the folder, in the order of the table. */
export async function summarize(config: Config): Promise<Summary> {
  const names = (await readdir(config.reports))
    .filter(
      (name) => name.startsWith('holdout-') && name.endsWith('.json') && !name.endsWith('-py.json'),
    )
    .sort();
  // One file after the other: the problem that stops the command is the one of the first file.
  const found: Entry[] = [];
  for (const name of names) found.push(...(await holdoutEntries(config, name)));
  const byId = new Map<string, Entry>();
  for (const entry of found) {
    if (byId.has(entry.id)) throw new Error(`Two reports for ${entry.id}`);
    byId.set(entry.id, entry);
  }
  const wanted =
    config.wanted ??
    config.order.flatMap((recipe) => config.models.map((model) => `${recipe}/${model}`));
  const missing = wanted.filter((id) => !byId.has(id));
  if (missing.length > 0) throw new Error(`No holdout report for ${missing.join(', ')}`);
  const stale = config.incomplete.filter((id) => byId.get(id)?.status !== 'incomplete');
  if (stale.length > 0)
    throw new Error(`Named in INCOMPLETE, but no such report: ${stale.join(', ')}`);
  const entries = wanted.map((id) => byId.get(id) as Entry);
  for (const item of config.superseded) entries.push(await supersededEntry(config, item, found));
  return {
    wave: config.wave,
    split: 'holdout',
    generatedBy: 'examples/metric-recipes/results/summarize.ts',
    entries,
  };
}

// --- The command --------------------------------------------------------------------------------

interface Options {
  wave: 1 | 2 | 3;
  reports?: string;
  fixtures: string;
  out?: string;
  check: boolean;
  requests: boolean;
}

/** The options that take a folder or a file, and the field of `Options` that each sets. */
const PATH_OPTIONS = { '--reports': 'reports', '--fixtures': 'fixtures', '--out': 'out' } as const;

const isPathOption = (argument: string): argument is keyof typeof PATH_OPTIONS =>
  Object.hasOwn(PATH_OPTIONS, argument);

function optionValue(argv: readonly string[], index: number): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new TypeError(`${argv[index]} needs a value`);
  }
  return value;
}

const WAVE_OF = { '1': 1, '2': 2, '3': 3 } as const;

function waveOf(value: string): 1 | 2 | 3 {
  if (!Object.hasOwn(WAVE_OF, value)) {
    throw new TypeError(`--wave needs 1, 2 or 3, got ${describeValue(value)}`);
  }
  return WAVE_OF[value as keyof typeof WAVE_OF];
}

function optionsOf(argv: readonly string[]): Required<Options> {
  const options: Options = {
    wave: 1,
    fixtures: DEFAULT_FIXTURES,
    check: false,
    requests: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? '';
    switch (argument) {
      case '--check':
        options.check = true;
        break;
      case '--requests':
        options.requests = true;
        break;
      case '--wave':
        options.wave = waveOf(optionValue(argv, index));
        index += 1;
        break;
      default:
        if (!isPathOption(argument)) {
          throw new TypeError(`Unknown option ${describeValue(argument)}`);
        }
        options[PATH_OPTIONS[argument]] = optionValue(argv, index);
        index += 1;
    }
  }
  if (options.check && options.requests) {
    throw new TypeError('--check and --requests are two commands: give one');
  }
  return {
    ...options,
    reports: options.reports ?? here(`../../../eval-results/w${options.wave}/`),
    out: options.out ?? here(`./wave${options.wave}.json`),
  };
}

/** The text of the file: `fileText`, with each case on one line, because there are thousands. */
export function resultsText(summary: Summary): string {
  const lines: string[] = [];
  const marked = {
    ...summary,
    entries: summary.entries.map((entry) => ({
      ...entry,
      cases: entry.cases.map((item) => {
        const fields = Object.entries(item).map(
          ([key, value]) => `"${key}": ${JSON.stringify(value)}`,
        );
        lines.push(`{ ${fields.join(', ')} }`);
        return `@case${lines.length - 1}`;
      }),
    })),
  };
  return fileText(marked).replace(/"@case(\d+)"/g, (_, index) => lines[Number(index)] ?? '');
}

/** `--requests`: the published file against the fixtures, with no report needed. */
async function requestsCommand(config: Config, file: string): Promise<void> {
  const summary = jsonOf(await readFile(file, 'utf8'), file) as Summary;
  const checked = await checkRequests(config, summary);
  process.stdout.write(`Checked the requests of ${checked} entries of ${file}\n`);
}

async function main(argv: readonly string[]): Promise<void> {
  const options = optionsOf(argv);
  const config: Config = {
    ...WAVES[options.wave],
    reports: options.reports,
    fixtures: options.fixtures,
  };
  if (options.requests) return requestsCommand(config, options.out);
  const summary = await summarize(config);
  const text = resultsText(summary);
  if (options.check) {
    const found = await readFile(options.out, 'utf8').catch(() => undefined);
    if (found !== text) {
      const where =
        found === undefined
          ? ' (the file is missing)'
          : ` (first difference: ${firstDifference(JSON.parse(found), JSON.parse(text))})`;
      throw new Error(`summarize --check: ${options.out} differs from the reports${where}`);
    }
  } else {
    await writeFile(options.out, text);
  }
  const verb = options.check ? 'Checked' : 'Wrote';
  const incomplete = summary.entries.filter(({ status }) => status === 'incomplete').length;
  process.stdout.write(
    `${verb} ${summary.entries.length} entries in ${options.out} (${incomplete} incomplete)\n`,
  );
}

if (import.meta.main) await main(process.argv.slice(2));
