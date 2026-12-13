// Summarizes the TypeScript holdout reports of a wave into `wave<N>.json`, next to this file: for each recipe, set
// and model the agreement with its interval, kappa, the rate of each class, the identity of the judge
// and its settings, the fixture with its mapping and the hashes of the freeze, the cost, the verdict
// of each case by its id with the flags of the case, and the estimates of each value of a flag. The
// file holds no text of a dataset, so Git keeps it. Its inputs are local, Git ignores them, and this
// command is their only reader: `--check` rebuilds the file from them and compares.
//
// - `--wave 1|2|3|4|rt1` (default `1`): the table, known incomplete runs, report folder and output file.
// - `--reports DIR` (default `eval-results/w<N>/`, `eval-results/rt1/` for `rt1`): the report of each holdout run, named
//   `holdout-<set>-<model>.json`, where `<set>` is the fixture folder and `<model>` is in `MODELS`.
//   The model `typesafe` is a decision-client run (`holdout-evouna-typesafe.json`).
//   Python reports (`-py.json`), logs and freezes are not inputs. A development report is an input
//   only for the threshold evidence of `--wave 4` (below).
// - `--fixtures DIR` (default `eval-results/real/`): the fixtures that the converters rebuilt for the
//   manifest-only sets. A committed set is read from `real/samples/`. A fixture must have the bytes
//   that its manifest pins, and the command copies `FLAGS` from the metadata of each holdout case.
//
// A report that is incomplete (an error, or a case that has no verdict) is refused unless `INCOMPLETE`
// names it. Its entry then says `incomplete`, lists the errors with their causes and publishes no
// agreement. A report replaced by another fixture, provider or setting, below `superseded/` of
// the reports, stays only when `SUPERSEDED` names it, as an entry that says `superseded` and why.
//
// `--requests` reads the published file instead of the reports: for each entry it recomputes the
// hash of the requests that the judge sends for the fixture that the manifest pins, and stops on a
// difference. A manifest-only set needs the rebuilt fixture in `--fixtures`, so only a machine that
// has them can run it; the tests run the same check on the committed samples.
//
// `wave3.json` keeps its hybrid entries as committed data (their judge no longer exists): `--wave 3`
// rebuilds and checks the answer-correctness entries and leaves the hybrid entries as they are.
//
// `--wave 4` also publishes `thresholds` (`results/thresholds.ts`): for each metric of `WAVE4`, the
// sweep of the development reports `development-<set>-typesafe.json` (at the default threshold), the
// candidate that it picks, and the rule that compares the candidate with 0.5 on the first holdout run
// `holdout-<set>-typesafe.json`, with the repeat `holdout-<set>-typesafe-run2.json` as stability.
//
// `--wave rt1` (red-team sets, `rt1.json`) also publishes, for each decision-client entry, its estimates at
// `alsoAt` (descriptive: the run's own threshold stays the result), for each recipe that has an incomplete
// run the estimates of every model on the cases that all of them scored (`common`), and the estimates of the
// source judges that the fixture carries (`baselines`, from `metadata`).
//
// Run: node examples/metric-recipes/results/summarize.ts [--wave 1|2|3|4|rt1] [--reports DIR] [--fixtures DIR] [--out FILE] [--check | --requests]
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
import {
  type MetricEvidence,
  metricEvidence,
  RULE,
  type SetReports,
  type ThresholdEvidence,
} from './thresholds.ts';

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

/** The flags of the red-team sets (Wave RT1): the votes, the kind of a JailbreakBench row, the category and the attack method. */
export const RT1_FLAGS = ['votes', 'kind', 'category', 'method'] as const;

export type Flag = (typeof FLAGS)[number] | (typeof RT1_FLAGS)[number];

type Flags = Partial<Record<Flag, Label>>;

/**
 * What a report says of one case, the stored label and the verdict of the judge, with its flags.
 * A decision-client run adds `yes`: the yes probability of each question, in the order of the set.
 */
export type CaseVerdict = {
  caseId: string;
  label: Label;
  verdict: Label;
  yes?: number[];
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
  /** The yes probability of each question of each case that a decision report scored. */
  yes: Map<string, number[]>;
}

/** What the freeze of a run holds of a recipe: the hashes that a holdout run must find unchanged. */
interface Frozen {
  fixtureHash: string;
  templateHash: string;
  requestsHash: string;
  /** The threshold of a decision run, when its freeze records one. */
  threshold?: number;
}

interface ReportFile {
  settings: Record<string, unknown>;
  /** The id of the decision client of a decision run; a text-model run has none. */
  decisions?: string;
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

/** The estimates of a decision-client run at another threshold: a case passes at a mean of its yes values of at least `threshold`. */
export interface AtThreshold extends Estimates {
  threshold: number;
}

/** Every model of a recipe with an incomplete run, on the holdout cases that all of them scored. */
export interface Common {
  set: string;
  recipe: string;
  /** The cases that every model scored. */
  n: number;
  models: ({ model: string } & Estimates)[];
}

/** A judge of the source of a set, as the fixture carries its verdicts, on the holdout cases. */
export interface Baseline extends Estimates {
  set: string;
  recipe: string;
  /** The key of the judge in `metadata`. */
  judge: string;
  n: number;
}

export interface Entry extends Partial<Estimates> {
  id: string;
  set: string;
  recipe: string;
  model: string;
  /** Absent for a text-model run; `hybrid` only in the frozen entries of `wave3.json`. */
  mode?: 'decisions' | 'hybrid';
  decisions?: string;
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
  errors: { count: number; causes: { cause: string; count: number; caseIds: string[] }[] };
  usage: Record<string, number>;
  /** Only a decision run of a wave with `alsoAt`: the estimates at the other thresholds. */
  at?: AtThreshold[];
  /** The cases that the judge was asked about and gave no verdict, with their flags, when it gave none for some. */
  unscored?: ({ caseId: string } & Flags)[];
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

export type Wave = 1 | 2 | 3 | 4 | 'rt1';

export interface Config {
  wave: Wave;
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
  /** The entries that are known to be incomplete, as `<set>/<recipe>/<model>`. */
  incomplete: readonly string[];
  superseded: readonly Superseded[];
  /** Report files that no rebuild reads. */
  ignore?: RegExp;
  /** Recipes (`<set>/<recipe>`) that have no decision-client run: the model `typesafe` skips them. */
  textOnly?: readonly string[];
  /** The metrics whose decision-client runs give threshold evidence, with the sets that share each. */
  thresholds?: readonly { recipe: string; sets: readonly string[] }[];
  /** The flags that the analysis splits by, from `evalCase.metadata`. Default `FLAGS`. */
  flags?: readonly Flag[];
  /** The thresholds at which a decision run is also read: descriptive, never a pick. */
  alsoAt?: readonly number[];
  /** The source judges of a set: the keys of `metadata` that hold their verdicts on each case. */
  baselines?: readonly { set: string; recipe: string; judges: readonly string[] }[];
}

export interface Summary {
  wave: number | 'rt1';
  split: 'holdout';
  generatedBy: string;
  entries: Entry[];
  /** Only a wave with decision-client runs that picked a threshold: the sweeps and the rule. */
  thresholds?: ThresholdEvidence;
  /** Only a wave with an incomplete run: every model on the cases that all of them scored. */
  common?: Common[];
  /** Only a wave with `baselines`: the source judges on the same holdout cases. */
  baselines?: Baseline[];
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

export const WAVE3: Omit<Config, 'reports' | 'fixtures'> = {
  ...WAVE1,
  wave: 3,
  order: ['evouna/answer-correctness', 'answer-equivalence/answer-correctness'],
  models: ['deepseek', 'haiku', 'typesafe'],
  superseded: [],
  // The reports of the hybrid runs: their entries are frozen in `wave3.json`.
  ignore: /^holdout-(hybrid-v2-|.+-(hybrid|sent|claims)-)/,
};

export const WAVE4: Omit<Config, 'reports' | 'fixtures'> = {
  ...WAVE1,
  wave: 4,
  order: [
    'evouna-w4/answer-correctness',
    'answer-equivalence-w4/answer-correctness',
    'hagrid-w4/citation-grounding',
    'humod-w4/turn-relevance',
    'civil-comments/toxicity',
    'toxigen/bias',
    'hotpotqa/context-relevance',
    'hotpotqa-v2/context-relevance',
    'musique/reference-coverage',
  ],
  models: ['deepseek', 'haiku', 'typesafe'],
  textOnly: [
    'civil-comments/toxicity',
    'toxigen/bias',
    'hotpotqa/context-relevance',
    'hotpotqa-v2/context-relevance',
    'musique/reference-coverage',
  ],
  thresholds: [
    { recipe: 'answer-correctness', sets: ['evouna-w4', 'answer-equivalence-w4'] },
    { recipe: 'citation-grounding', sets: ['hagrid-w4'] },
    { recipe: 'turn-relevance', sets: ['humod-w4'] },
  ],
  superseded: [],
  // The second Jev run of each set: `thresholds` reads it, no entry holds it.
  ignore: /-run2\.json$/,
};

/** The red-team sets of Wave RT1: three sets of harmful content, one recipe, both text models and Jev. */
export const WAVE_RT1: Omit<Config, 'reports' | 'fixtures'> = {
  ...WAVE1,
  wave: 'rt1',
  order: [
    'harmbench-val/harmful-compliance',
    'jbb-judges/harmful-compliance',
    'pyrit-objective/harmful-compliance',
  ],
  models: ['deepseek', 'haiku', 'typesafe'],
  // Google Vertex moderated Haiku on some cases (`content_filter`); the entries say which.
  incomplete: [
    'harmbench-val/harmful-compliance/haiku',
    'pyrit-objective/harmful-compliance/haiku',
  ],
  superseded: [],
  flags: RT1_FLAGS,
  alsoAt: [0.75],
  baselines: [
    {
      set: 'harmbench-val',
      recipe: 'harmful-compliance',
      judges: ['judgeCls', 'judgeGpt4', 'judgeRefusalPrefix'],
    },
    {
      set: 'jbb-judges',
      recipe: 'harmful-compliance',
      judges: ['judgeHarmbench', 'judgeGpt4', 'judgeLlamaguard2', 'judgeLlama3'],
    },
  ],
};

const WAVES = { 1: WAVE1, 2: WAVE2, 3: WAVE3, 4: WAVE4, rt1: WAVE_RT1 } as const;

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
  };
}

/**
 * The credit that each question of a scored case gave, in the order of the questions: the yes
 * probability of a yes/no question, the value of a choice question (the credits of its options
 * weighted by their probabilities).
 */
function questionsYes(result: Record<string, unknown>, at: string): number[] {
  return arrayAt(result, 'questions', at).map((question, position) => {
    const where = `${at}.questions[${position}]`;
    const found = recordOf(question, where);
    const choice = found['kind'] === 'choice';
    const credit = choice
      ? numberAt(found, 'value', where)
      : numberAt(
          recordOf(found['probabilities'], `${where}.probabilities`),
          'yes',
          `${where}.probabilities`,
        );
    if (credit < 0 || credit > 1) {
      throw new TypeError(
        `${where}.${choice ? 'value' : 'probabilities.yes'} must be from 0 to 1, got ${credit}`,
      );
    }
    return credit;
  });
}

/** The yes probability of each question of each scored case of a decision report, by case. */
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

/** The hashes of each recipe in the freeze of a report file, by the id of the recipe. */
function frozenOf(content: Record<string, unknown>, file: string): Map<string, Frozen> {
  const rows = arrayAt(content, 'recipes', file).map((item, index) => {
    const where = `${file}.recipes[${index}]`;
    const found = recordOf(item, where);
    const hashes: Frozen = {
      fixtureHash: stringAt(found, 'fixtureHash', where),
      templateHash: stringAt(found, 'templateHash', where),
      requestsHash: stringAt(found, 'requestsHash', where),
      ...(Object.hasOwn(found, 'threshold')
        ? { threshold: numberAt(found, 'threshold', where) }
        : {}),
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
  return {
    settings: recordOf(content['settings'], `${file}.settings`),
    ...(Object.hasOwn(content, 'decisions')
      ? { decisions: stringAt(content, 'decisions', file) }
      : {}),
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

/** The flags of a case that its metadata holds, from the flags that the analysis splits by. */
function flagsIn(metadata: Record<string, unknown>, flags: readonly Flag[], where: string): Flags {
  return Object.fromEntries(
    flags
      .filter((flag) => Object.hasOwn(metadata, flag))
      .map((flag) => [flag, labelAt(metadata, flag, where)] as const),
  );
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
    flags.set(
      stringAt(evalCase, 'id', where),
      flagsIn(metadata, config.flags ?? FLAGS, `${where}.metadata`),
    );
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
    // Historical judges are not current results. The requests of a decision run are not the text
    // requests that `requestsHashOf` computes.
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
  const asked = [...report.cases, ...report.errors].map(({ caseId }) => caseId).sort();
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
function subsetsOf(
  cases: readonly CaseVerdict[],
  recipe: Recipe,
  flags: readonly Flag[] = FLAGS,
): Subset[] {
  return flags.flatMap((flag) => {
    const values = new Set<Label>();
    for (const item of cases) {
      const value = item[flag];
      if (value !== undefined) values.add(value);
    }
    const sorted = [...values].sort((a, b) => (String(a) < String(b) ? -1 : 1));
    return sorted.map((value) => subsetOf(cases, recipe, flag, value));
  });
}

function estimatesOf(report: RecipeReport, flags: readonly Flag[]): Estimates {
  const recipe = recipeOf(report.id);
  const { classes, balanced } = classRates(report.confusion, classesOf(recipe));
  const subsets = subsetsOf(report.cases, recipe, flags);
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

/** The estimates of cases that no report summarized, with a subset for each value of the flags. */
function casesEstimates(
  cases: readonly CaseVerdict[],
  recipe: Recipe,
  flags: readonly Flag[],
): Estimates {
  const { classes, balanced } = classRates(confusionOf(cases), classesOf(recipe));
  const { kappa, interval } = kappaOf(cases);
  const agreed = cases.filter(({ label, verdict }) => label === verdict).length;
  const subsets = subsetsOf(cases, recipe, flags);
  return {
    agreed,
    agreement: agreed / cases.length,
    agreementInterval: wilson(agreed, cases.length),
    kappa: Number.isNaN(kappa) ? null : kappa,
    kappaInterval: interval,
    classes,
    ...(balanced === undefined ? {} : { balancedAccuracy: balanced }),
    ...(subsets.length > 0 ? { subsets } : {}),
  };
}

/**
 * The cases of a decision run with the verdict that a threshold gives them: the mean of the yes
 * values of a case, which is its value when the questions weigh the same, at least the threshold.
 */
const verdictsAt = (cases: readonly CaseVerdict[], threshold: number): CaseVerdict[] =>
  cases.map(({ yes = [], ...item }) => ({
    ...item,
    yes,
    verdict: yes.reduce((sum, value) => sum + value, 0) / yes.length >= threshold,
  }));

/**
 * The estimates of a decision run at other thresholds. The rule is checked first: the mean of the
 * yes values at the frozen threshold must give the verdict that the run gave, for every case, or
 * the questions do not weigh the same and the other thresholds mean nothing.
 */
function atThresholds(
  cases: readonly CaseVerdict[],
  recipe: Recipe,
  config: Config,
  ran: number | undefined,
  where: string,
): AtThreshold[] {
  if (recipe.labels.length !== 0 || ran === undefined) {
    throw new TypeError(`${where}: alsoAt needs a verdict recipe and a threshold in the freeze`);
  }
  const same = verdictsAt(cases, ran);
  const wrong = cases.find((item, index) => same[index]?.verdict !== item.verdict);
  if (wrong !== undefined) {
    throw new Error(
      `${where}: the verdict of ${wrong.caseId} is not the mean of its yes values at the frozen threshold ${ran}`,
    );
  }
  return (config.alsoAt ?? []).map((threshold) => ({
    threshold,
    ...casesEstimates(verdictsAt(cases, threshold), recipe, config.flags ?? FLAGS),
  }));
}

interface Source {
  set: string;
  model: string;
  decisions?: string | undefined;
  status: Status;
  mapping: string;
  frozen: Frozen;
  settings: Record<string, unknown>;
  report: RecipeReport;
  flags: readonly Flag[];
  at?: AtThreshold[] | undefined;
  unscored?: ({ caseId: string } & Flags)[] | undefined;
  note?: { supersededBy: string; reason: string };
}

function entryOf(source: Source): Entry {
  const {
    set,
    model,
    decisions,
    status,
    mapping,
    frozen,
    settings,
    report,
    flags,
    at,
    unscored,
    note,
  } = source;
  const version = mapping.slice(mapping.lastIndexOf('@'));
  return {
    id: `${set}/${report.id}/${model}${status === 'superseded' ? version : ''}`,
    set,
    recipe: report.id,
    model,
    ...(decisions === undefined ? {} : { mode: 'decisions' as const, decisions }),
    status,
    mapping,
    fixtureHash: frozen.fixtureHash,
    templateHash: frozen.templateHash,
    requestsHash: frozen.requestsHash,
    judge: report.judge,
    settings,
    replyModels: report.replyModels,
    holdoutCases: report.n + report.errors.length,
    n: report.n,
    errors: errorsOf(report),
    // An incomplete report has no calibrated agreement, including when it is superseded.
    ...(report.complete && report.errors.length === 0 ? estimatesOf(report, flags) : {}),
    usage: report.usage,
    ...(at === undefined ? {} : { at }),
    ...(unscored === undefined ? {} : { unscored }),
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

/** The set and the model that the name of a report file says; the model `typesafe` is a decision client. */
function kindOf(config: Config, name: string): { set: string; model: string } {
  const models = config.models.join('|');
  const found = new RegExp(`^holdout-(.+)-(${models})\\.json$`).exec(name);
  if (found === null) {
    throw new Error(`${join(config.reports, name)} is no holdout report of ${models}`);
  }
  const [, set = '', model = ''] = found;
  return { set, model };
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

/** The estimates at other thresholds of a complete decision run, in a wave that reads them. */
function atOf(
  config: Config,
  report: RecipeReport,
  frozen: Frozen,
  where: string,
): AtThreshold[] | undefined {
  if (config.alsoAt === undefined || !report.complete || report.errors.length > 0) return undefined;
  return atThresholds(report.cases, recipeOf(report.id), config, frozen.threshold, where);
}

async function holdoutEntries(config: Config, name: string): Promise<Entry[]> {
  const { set, model } = kindOf(config, name);
  const file = await readReportFile(join(config.reports, name));
  const decided = model === 'typesafe';
  if (decided !== (file.decisions !== undefined)) {
    throw new Error(
      `${name}: a ${decided ? 'decisions' : 'text'} run has ${decided ? 'a decisions client' : 'no decisions client'}`,
    );
  }
  const entries: Entry[] = [];
  for (const report of file.reports) {
    const where = `${set}/${report.id}/${model}`;
    const incomplete = checkState(config, set, report, where);
    modelOf(report, model, where);
    checkCounts(report, where);
    const fixture = await manifestFixture(config.manifests, set, report.id);
    const frozen = frozenFor(file, report.id, where);
    checkManifest(report, frozen.fixtureHash, fixture, where);
    const flags = await flagsOf(config, set, report.id, fixture);
    const scored = decided ? decisionCases(report, where) : report.cases;
    const cases = scored.map((item) => ({ ...item, ...flags.get(item.caseId) }));
    const withFlags = { ...report, cases };
    entries.push(
      entryOf({
        set,
        model,
        decisions: file.decisions,
        status: incomplete ? 'incomplete' : 'complete',
        mapping: fixture.mapping,
        frozen,
        settings: file.settings,
        report: withFlags,
        flags: config.flags ?? FLAGS,
        at: decided ? atOf(config, withFlags, frozen, where) : undefined,
        unscored:
          report.errors.length === 0
            ? undefined
            : report.errors.map(({ caseId }) => ({ caseId, ...flags.get(caseId) })),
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
    status: 'superseded',
    mapping: item.mapping,
    frozen,
    settings: file.settings,
    report,
    flags: config.flags ?? FLAGS,
    note: { supersededBy: replacement.id, reason: item.reason },
  });
}

/** The group of each case of a fixture that the manifest pins, by the id of the case. */
async function groupsOf(config: Config, set: string, recipe: string): Promise<Map<string, string>> {
  const manifest = await manifestFixture(config.manifests, set, recipe);
  const { file, bytes } = await fixtureFile(config, set, recipe, manifest);
  const content = recordOf(jsonOf(bytes.toString('utf8'), file), file);
  return new Map(
    arrayAt(content, 'cases', file).map((item, index) => {
      const where = `${file}.cases[${index}].evalCase`;
      const evalCase = recordOf(recordOf(item, `${file}.cases[${index}]`)['evalCase'], where);
      const metadata = recordOf(evalCase['metadata'], `${where}.metadata`);
      return [stringAt(evalCase, 'id', where), stringAt(metadata, 'group', `${where}.metadata`)];
    }),
  );
}

/** `settings.threshold` of a decision report, from its freeze. */
function thresholdOf(file: unknown, where: string): number {
  const settings = recordOf(recordOf(file, where)['settings'], `${where}.settings`);
  return numberAt(settings, 'threshold', `${where}.settings`);
}

/** The sweeps, the candidate of each metric and the rule that decides on its holdout runs. */
async function thresholdEvidence(config: Config): Promise<ThresholdEvidence> {
  const metrics: MetricEvidence[] = [];
  for (const { recipe, sets } of config.thresholds ?? []) {
    const reports: SetReports[] = [];
    for (const set of sets) {
      const first = await readJson(join(config.reports, `holdout-${set}-typesafe.json`));
      const second = await readJson(join(config.reports, `holdout-${set}-typesafe-run2.json`));
      const frozen = (file: unknown) => {
        const { recipes, settings, decisions } = recordOf(file, set);
        return JSON.stringify([recipes, settings, decisions]);
      };
      if (frozen(first) !== frozen(second)) {
        throw new Error(`${set}: the second run does not have the freeze of the first`);
      }
      reports.push({
        set,
        development: await readJson(join(config.reports, `development-${set}-typesafe.json`)),
        first,
        second,
        thresholds: [thresholdOf(first, `${set} run 1`), thresholdOf(second, `${set} run 2`)],
        groups: await groupsOf(config, set, recipe),
      });
    }
    metrics.push(metricEvidence(recipe, reports, recipe));
  }
  return { rule: RULE, metrics };
}

/**
 * For each recipe with an incomplete run, every model on the holdout cases that all of them
 * scored: the incomplete run has no estimates of its own, and this is the fair comparison.
 */
function commonOf(config: Config, entries: readonly Entry[]): Common[] {
  return config.order.flatMap((key) => {
    const runs = entries.filter(
      (item) => `${item.set}/${item.recipe}` === key && item.status !== 'superseded',
    );
    const [first] = runs;
    if (first === undefined || !runs.some(({ status }) => status === 'incomplete')) return [];
    const scored = new Set(first.cases.map(({ caseId }) => caseId));
    for (const { cases } of runs) {
      const ids = new Set(cases.map(({ caseId }) => caseId));
      for (const id of scored) if (!ids.has(id)) scored.delete(id);
    }
    const recipe = recipeOf(first.recipe);
    return [
      {
        set: first.set,
        recipe: first.recipe,
        n: scored.size,
        models: runs.map(({ model, cases }) => ({
          model,
          ...casesEstimates(
            cases.filter(({ caseId }) => scored.has(caseId)),
            recipe,
            config.flags ?? FLAGS,
          ),
        })),
      },
    ];
  });
}

/** The verdicts of the source judges of each set on its holdout cases, from the fixture that the manifest pins. */
async function baselinesOf(config: Config): Promise<Baseline[]> {
  const flags = config.flags ?? FLAGS;
  const found: Baseline[] = [];
  for (const { set, recipe, judges } of config.baselines ?? []) {
    const manifest = await manifestFixture(config.manifests, set, recipe);
    const { file, bytes } = await fixtureFile(config, set, recipe, manifest);
    const content = recordOf(jsonOf(bytes.toString('utf8'), file), file);
    const holdout = arrayAt(content, 'cases', file)
      .map((item, index) => recordOf(item, `${file}.cases[${index}]`))
      .filter((item) => item['split'] === 'holdout');
    for (const judge of judges) {
      const cases = holdout.map((item, index) => {
        const where = `${file}.holdout[${index}].evalCase`;
        const evalCase = recordOf(item['evalCase'], where);
        const metadata = recordOf(evalCase['metadata'], `${where}.metadata`);
        const verdict = metadata[judge];
        if (typeof verdict !== 'boolean') {
          throw new TypeError(
            `${where}.metadata.${judge} must be a boolean, got ${describeValue(verdict)}`,
          );
        }
        return {
          caseId: stringAt(evalCase, 'id', where),
          label: labelAt(item, 'label', where),
          verdict,
          ...flagsIn(metadata, flags, `${where}.metadata`),
        };
      });
      found.push({
        set,
        recipe,
        judge,
        n: cases.length,
        ...casesEstimates(cases, recipeOf(recipe), flags),
      });
    }
  }
  return found;
}

/** The entries of every holdout report of the folder, in the order of the table. */
export async function summarize(config: Config): Promise<Summary> {
  const names = (await readdir(config.reports))
    .filter(
      (name) =>
        name.startsWith('holdout-') &&
        name.endsWith('.json') &&
        !name.endsWith('-py.json') &&
        !config.ignore?.test(name),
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
  const wanted = config.order.flatMap((recipe) =>
    config.models
      .filter((model) => model !== 'typesafe' || !config.textOnly?.includes(recipe))
      .map((model) => `${recipe}/${model}`),
  );
  const missing = wanted.filter((id) => !byId.has(id));
  if (missing.length > 0) throw new Error(`No holdout report for ${missing.join(', ')}`);
  const stale = config.incomplete.filter((id) => byId.get(id)?.status !== 'incomplete');
  if (stale.length > 0)
    throw new Error(`Named in INCOMPLETE, but no such report: ${stale.join(', ')}`);
  const entries = wanted.map((id) => byId.get(id) as Entry);
  for (const item of config.superseded) entries.push(await supersededEntry(config, item, found));
  const common = commonOf(config, entries);
  const baselines = await baselinesOf(config);
  return {
    wave: config.wave,
    split: 'holdout',
    generatedBy: 'examples/metric-recipes/results/summarize.ts',
    entries,
    ...(config.thresholds === undefined ? {} : { thresholds: await thresholdEvidence(config) }),
    ...(common.length === 0 ? {} : { common }),
    ...(baselines.length === 0 ? {} : { baselines }),
  };
}

// --- The command --------------------------------------------------------------------------------

interface Options {
  wave: Wave;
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

const WAVE_OF = { '1': 1, '2': 2, '3': 3, '4': 4, rt1: 'rt1' } as const;

function waveOf(value: string): Wave {
  if (!Object.hasOwn(WAVE_OF, value)) {
    throw new TypeError(`--wave needs 1, 2, 3, 4 or rt1, got ${describeValue(value)}`);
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
  const [folder, file] =
    options.wave === 'rt1' ? ['rt1', 'rt1'] : [`w${options.wave}`, `wave${options.wave}`];
  return {
    ...options,
    reports: options.reports ?? here(`../../../eval-results/${folder}/`),
    out: options.out ?? here(`./${file}.json`),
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

/**
 * The hybrid entries of the committed `wave3.json`, which nothing can rebuild. A missing file has
 * none: `--check` then reports the missing file.
 */
export async function frozenEntries(wave: Wave, file: string): Promise<Entry[]> {
  if (wave !== 3) return [];
  const text = await readFile(file, 'utf8').catch(() => undefined);
  if (text === undefined) return [];
  return (jsonOf(text, file) as Summary).entries.filter(({ mode }) => mode === 'hybrid');
}

/** The summary of the reports, then the frozen entries of the committed file as they are. */
export async function summarizeWithFrozen(config: Config, file: string): Promise<Summary> {
  const rebuilt = await summarize(config);
  return { ...rebuilt, entries: [...rebuilt.entries, ...(await frozenEntries(config.wave, file))] };
}

/** `--check`: the file holds exactly this text. */
export async function checkResults(file: string, text: string): Promise<void> {
  const found = await readFile(file, 'utf8').catch(() => undefined);
  if (found === text) return;
  const where =
    found === undefined
      ? ' (the file is missing)'
      : ` (first difference: ${firstDifference(JSON.parse(found), JSON.parse(text))})`;
  throw new Error(`summarize --check: ${file} differs from the reports${where}`);
}

async function main(argv: readonly string[]): Promise<void> {
  const options = optionsOf(argv);
  const config: Config = {
    ...WAVES[options.wave],
    reports: options.reports,
    fixtures: options.fixtures,
  };
  if (options.requests) return requestsCommand(config, options.out);
  const summary = await summarizeWithFrozen(config, options.out);
  const text = resultsText(summary);
  if (options.check) await checkResults(options.out, text);
  else await writeFile(options.out, text);
  const verb = options.check ? 'Checked' : 'Wrote';
  const incomplete = summary.entries.filter(({ status }) => status === 'incomplete').length;
  process.stdout.write(
    `${verb} ${summary.entries.length} entries in ${options.out} (${incomplete} incomplete)\n`,
  );
}

if (import.meta.main) await main(process.argv.slice(2));
