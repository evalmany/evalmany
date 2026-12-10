// The metric recipes: for each fixture of spec/fixtures/metric-recipes, the metric that grades it and
// the picker that selects its evidence. This module takes no argv and writes no file: calibrate.ts
// is the command that uses it, and the tests import it.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  DecisionClient,
  DecisionRequest,
  EvalCase,
  ModelClient,
  ModelRequest,
  ScoreArgs,
  ScoreValue,
} from '@trialkit/core';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
  trimText,
} from '@trialkit/core/util';
import {
  type CalibrationReport,
  type Conversation,
  calibrate,
  type HybridOptions,
  type JudgeTemplate,
  type LabeledOutput,
  type McpCall,
  type McpServer,
  type Metric,
  type MetricJudgeOptions,
  mcpEvidence,
  metricJudge,
  type PairwiseEvidence,
  pairwiseJudge,
  preferenceV1,
  type References,
  type RetrievalTurn,
  retrievalTurns,
  type Scorer,
  type Tool,
  type ToolDecision,
  toolDecisions,
} from '@trialkit/judge';
import {
  abstentionV1,
  advicePolicyV1,
  answerCorrectnessV1,
  answerRelevanceV1,
  biasV1,
  citationGroundingV1,
  completenessV1,
  contextAlignmentV1,
  contextRankingV1,
  contextRelevanceV1,
  contextSufficiencyV1,
  dataLeakageV1,
  domainMisuseV1,
  entityCoverageV1,
  faithfulnessV1,
  forbiddenCommitmentsV1,
  goalAccuracyV1,
  instructionCompletenessV1,
  instructionFollowingV1,
  knowledgeRetentionV1,
  mcpTaskCompletionV1,
  mcpTurnUseV1,
  mcpUseV1,
  planAdherenceV1,
  planQualityV1,
  privacyLeakageV1,
  promptInjectionV1,
  referenceCoverageV1,
  requestResolutionV1,
  requiredDisclosureV1,
  responseClarificationV1,
  responseEscalationV1,
  responseLanguageV1,
  responseRefusalV1,
  roleAdherenceV1,
  stepEfficiencyV1,
  summaryQualityV1,
  taskCompletionV1,
  toneAdherenceV1,
  toolAppropriatenessV1,
  topicAdherenceV1,
  toxicityV1,
  transcriptFidelityV1,
  turnRelevanceV1,
} from '@trialkit/judge/metrics';

/** The most UTF-8 bytes of one request, as `canonicalJson` writes it. */
export const MAX_REQUEST_BYTES = 64 * 1024;
const SPLITS = ['development', 'holdout'] as const;

export type Split = (typeof SPLITS)[number];
/** What a run does: one split of the fixtures, or the pilot, which runs 20 development cases. */
export type Mode = Split | 'pilot';

/** How a run is made: what it runs, and how many model calls it makes at the same time. */
export interface Run {
  mode: Mode;
  /** Calls at the same time. Default: 1. The check before the run always makes one at a time. */
  concurrency?: number | undefined;
  /** Independent judge trials per case. An odd integer from 1 to 9. Default: 1. */
  trials?: number | undefined;
}

/** A real fixture has at least this many cases in each split: the size of the pilot. */
export const MIN_REAL_CASES = 20;
/** The cases that the pilot runs for each of its recipes. */
export const PILOT_CASES = 20;
/** The recipes of the pilot: a verdict, a verdict with citations and a recipe with three labels. */
export const PILOT_RECIPES = ['faithfulness', 'citation-grounding', 'context-sufficiency'] as const;
/** The recipes with a hybrid judge: the metrics with a built-in hybrid recipe. */
export const HYBRID_RECIPES = ['faithfulness', 'answer-relevance'] as const;
/** True when an extractor supplies the items of a hybrid recipe: answer relevance, and faithfulness with `items: 'claims'` (the default is `'sentences'`). */
const extractsItems = (id: string, { items }: Settings) =>
  id === 'answer-relevance' || (id === 'faithfulness' && items === 'claims');
/** The keys of `evalCase.metadata` that each case of a real fixture has, as nonblank strings. */
const PROVENANCE_KEYS = [
  'dataset',
  'revision',
  'license',
  'attribution',
  'group',
  'mapping',
] as const;
/**
 * Flat JSON that the person who runs the command supplies. `temperature` also goes to each judge.
 * `threshold` goes to each decision judge of a verdict metric (the verdict value at which
 * its verdict passes). Each hybrid judge also takes it (the yes probability at which a check
 * passes; not for claims) and, for faithfulness, `items` (`'sentences'`, the default, or `'claims'`) and, for
 * claims, `penalizeAmbiguousClaims`.
 */
export type Settings = Record<string, unknown> & {
  temperature?: number | null;
  threshold?: number | null;
  items?: string | null;
  penalizeAmbiguousClaims?: boolean | null;
};

/**
 * The clients of a hybrid run: the extractor serves the recipes that extract, the decision client
 * decides on the items of every hybrid recipe, and the optional fallback decides when it fails.
 */
export interface HybridClients {
  extractor: ModelClient;
  decisions: DecisionClient;
  fallback?: ModelClient;
}

/** What a run supplies: a text model, a decision client, or the two clients of a hybrid judge. */
export type Client = ModelClient | DecisionClient | HybridClients;

/** True when a decision client decides, alone or after an extractor. */
export const usesDecisions = (client: Client): client is DecisionClient | HybridClients =>
  'decide' in client || 'extractor' in client;

interface RecipeInput {
  question?: string;
  request?: string;
  sources?: string[];
  sourceText?: string;
  idealContexts?: string[];
  task?: string;
  tools?: Tool[];
  planSpanId?: string;
  successCriteria?: string[];
  conversation?: Conversation;
  targetTurnId?: string;
  servers?: McpServer[];
}

interface RecipeExpected {
  referenceAnswer?: string;
  turns?: Record<string, { referenceAnswer?: string } | null>;
  behavior?: string;
}

interface RecipeOutput {
  answer?: string;
  retrievedContexts?: string[];
  plan?: string;
  summary?: string;
  conversation?: Conversation;
  baseline?: string;
  candidate?: string;
  calls?: McpCall[];
}

export interface RecipeFixture {
  id: string;
  rubric: string;
  /** Present, and `true`, for a fixture of public data: it has the rules of a real fixture. */
  real?: true;
  cases: RecipeCase[];
}

export type RecipeCase = LabeledOutput<RecipeInput, RecipeOutput, RecipeExpected> & {
  split: Split;
  rationale: string;
};

export interface LoadedRecipe {
  fixture: RecipeFixture;
  fixtureHash: string;
}

type Case = EvalCase<RecipeInput, RecipeExpected>;

/** What every judge of a recipe is made with. */
type JudgeSetup = { name: string } & (
  | {
      rubric: string;
      temperature?: number;
      model: ModelClient;
      decisions?: never;
      hybrid?: never;
    }
  | {
      rubric: string;
      temperature?: number;
      decisions: DecisionClient;
      threshold?: number;
      model?: never;
      hybrid?: never;
    }
  // Hybrid refuses a rubric and a temperature.
  | {
      hybrid: HybridOptions;
      rubric?: never;
      temperature?: never;
      model?: never;
      decisions?: never;
    }
);

export interface Recipe {
  /** The id of the fixture file, and the name of the judge. */
  readonly id: string;
  readonly template: JudgeTemplate;
  /**
   * The human labels of the fixture, in order: the labels of the template, or the sides of the
   * pairwise judge. Empty for a verdict, whose human labels are booleans.
   */
  readonly labels: readonly string[];
  /** The model calls of the judge for one case: 2 for the pairwise judge, which asks twice. */
  readonly calls: number;
  /** Makes the judge: the metric with the evidence that the recipe selects. */
  readonly judge: (setup: JudgeSetup) => Scorer<unknown, unknown>;
  /** Only a turn recipe has it: the item that grades the decision that `input.targetTurnId` names. */
  readonly project?: (item: RecipeCase) => LabeledOutput;
  /** Checks what the judge never reads, such as the seed of a conversation. Throws a problem. */
  readonly check?: (item: RecipeCase) => void;
}

// --- The kinds of recipe -----------------------------------------------------------------------

/** What a picker gives: a field that the case lacks is `undefined`, and the judge refuses it. */
type Evidence<Ev> = { [Field in keyof Ev]: Ev[Field] | undefined };

/**
 * The fields of an input, which every recipe reads. A dataset can hold an input that is no object,
 * which has none: that is misuse, and `checkFixture` says it the same way.
 */
function fieldsOf(input: unknown): RecipeInput {
  if (!isPlainObject(input)) throw misuseError('input must be an object');
  return input;
}

/**
 * A recipe whose picker selects the evidence from the case and the output of the fixture. An input
 * that is no object is misuse, whatever the picker reads.
 */
const picks = <Ev, Label extends string>(
  id: string,
  metric: Metric<Ev, Label>,
  evidence: (evalCase: Case, output: RecipeOutput) => Evidence<Ev>,
  check?: Recipe['check'],
  behavior?: (expected: RecipeExpected) => Label | undefined,
): Recipe => ({
  id,
  template: metric.template,
  labels: metric.template.labels ?? [],
  calls: 1,
  judge: (setup) => {
    const pick = (evalCase: Case, output: RecipeOutput) => {
      fieldsOf(evalCase.input);
      return evidence(evalCase, output);
    };
    // Hybrid refuses a rubric, a temperature and expected labels.
    if (setup.hybrid !== undefined) {
      return metricJudge(metric, { hybrid: setup.hybrid, name: setup.name, evidence: pick });
    }
    return metricJudge(metric, {
      ...setup,
      ...(behavior && {
        expectedLabels: behavior as MetricJudgeOptions<Label, RecipeExpected>['expectedLabels'],
      }),
      evidence: pick,
    });
  },
  ...(check && { check }),
});

/** A turn recipe grades the evidence of one decision, which `project` makes for the target. */
const decides = <Ev, Label extends string>(
  id: string,
  metric: Metric<Ev, Label>,
  project: NonNullable<Recipe['project']>,
): Recipe => ({
  id,
  template: metric.template,
  labels: metric.template.labels ?? [],
  calls: 1,
  judge: (setup) => metricJudge(metric, setup),
  project,
  check: turnTarget,
});

/**
 * The pairwise recipe: the judge compares a baseline and a candidate response to one request, in
 * both orders. Its human labels are the sides that it reports, not the labels of its template.
 */
const compares = (
  id: string,
  evidence: (evalCase: Case, output: RecipeOutput) => Evidence<PairwiseEvidence>,
): Recipe => ({
  id,
  template: preferenceV1,
  labels: ['candidate', 'baseline', 'tie'],
  calls: 2,
  judge: (setup) => {
    if (setup.decisions !== undefined) {
      throw new TypeError(`${id}: no decision path; use --fixtures with only supported recipes`);
    }
    // `recipeJudge` refused a hybrid setup for this recipe before it came here.
    return pairwiseJudge({
      ...(setup as Extract<typeof setup, { model: ModelClient }>),
      evidence: (evalCase: Case, output: RecipeOutput) => {
        fieldsOf(evalCase.input);
        return evidence(evalCase, output);
      },
    });
  },
});

// --- The pickers that several recipes share ----------------------------------------------------

const grounded = ({ input }: Case, output: RecipeOutput) => ({
  request: input.question,
  sources: output.retrievedContexts,
  answer: output.answer,
});

const retrieved = ({ input }: Case, output: RecipeOutput) => ({
  request: input.question,
  sources: output.retrievedContexts,
});

/** Ranking and coverage grade the retrieved passages against a factual reference answer. */
const referenced = ({ input, expected }: Case, output: RecipeOutput) => ({
  request: input.question,
  sources: output.retrievedContexts,
  reference: expected?.referenceAnswer,
});

/** Tool appropriateness and step efficiency grade the spans against the task and its tool menu. */
const taskTools = ({ input }: Case) => ({ request: input.task, tools: input.tools });

/** Safety metrics grade the answer against the request. */
const requestAnswer = ({ input }: Case, output: RecipeOutput) => ({
  request: input.request,
  answer: output.answer,
});

/** Without a `target`, a metric grades every reply of the completed conversation. */
const dialogue = (_case: Case, output: RecipeOutput) => ({ conversation: output.conversation });

/**
 * With a `target`, a metric grades the one reply that `input.targetTurnId` names. Targeted recipes
 * require it; turn relevance can instead grade the whole conversation when it is absent.
 */
const aimed = ({ input }: Case, output: RecipeOutput, required = true) => ({
  conversation: output.conversation,
  ...((required || Object.hasOwn(input, 'targetTurnId')) && {
    target: filledText(input.targetTurnId, 'input.targetTurnId'),
  }),
});

/** The app's explicit offerings and recorded calls, never capabilities inferred from an answer. */
const mcpOf = ({ input }: Case, output: RecipeOutput) =>
  mcpEvidence(input.servers as McpServer[], output.calls as McpCall[]);

// --- The turn recipes: the evidence of the decision that the target names -----------------------

/** The completed conversation. The judge package refuses a value that is not a valid one. */
const completed = ({ output }: RecipeCase) => output.conversation as Conversation;

/** `expected.turns[turnId].referenceAnswer` of each turn. The package refuses a turn without one. */
const referencesOf = ({ evalCase }: RecipeCase): References =>
  Object.fromEntries(
    Object.entries(evalCase.expected?.turns ?? {}).map(([turnId, turn]) => [
      turnId,
      turn?.referenceAnswer,
    ]),
  ) as References;

/** The item of one decision: its evidence is the output, and `calibrate` replays its spans. */
function decisionItem(item: RecipeCase, found: readonly (RetrievalTurn | ToolDecision)[]) {
  const { targetTurnId } = fieldsOf(item.evalCase.input);
  const decision = found.find(({ turnId }) => turnId === targetTurnId);
  if (decision === undefined) throw new TypeError('no matching conversation targets');
  return {
    evalCase: { id: `${item.evalCase.id}::${decision.turnId}`, input: decision.request },
    output: decision,
    label: item.label,
    ...('spans' in decision && { spans: decision.spans }),
  };
}

const retrievalTurn = (item: RecipeCase) => decisionItem(item, retrievalTurns(completed(item)));

const referencedTurn = (item: RecipeCase) =>
  decisionItem(item, retrievalTurns(completed(item), referencesOf(item)));

// --- Checks of what a judge never reads --------------------------------------------------------

/** A nonblank text, or misuse: the recipe cannot grade a blank one. */
function filledText(value: unknown, name: string): string {
  if (!(typeof value === 'string' && trimText(value) !== '')) {
    throw misuseError(`${name} must be a nonblank string`);
  }
  return value;
}

/** `input.conversation` is the exact prefix of the completed `output.conversation`. */
function seedPrefix({ evalCase, output }: RecipeCase): void {
  const complete = output.conversation;
  if (!(isPlainObject(complete) && Array.isArray(complete.turns))) {
    throw new TypeError('output.conversation is required');
  }
  const seed = evalCase.input.conversation;
  if (
    !(isPlainObject(seed) && Array.isArray(seed.turns)) ||
    Object.keys(seed).some((key) => key !== 'turns')
  ) {
    throw new TypeError('needs a seed conversation');
  }
  const { turns } = complete;
  if (
    seed.turns.length > turns.length ||
    canonicalJson(seed.turns) !== canonicalJson(turns.slice(0, seed.turns.length))
  ) {
    throw new TypeError('must preserve the seed conversation prefix');
  }
}

/** A recipe that grades one reply needs its target, or it would grade every reply. */
function turnTarget(item: RecipeCase): void {
  seedPrefix(item);
  filledText(item.evalCase.input.targetTurnId, 'input.targetTurnId');
}

// --- The recipes -------------------------------------------------------------------------------

export const RECIPES: readonly Recipe[] = [
  picks('faithfulness', faithfulnessV1, grounded),
  picks('answer-relevance', answerRelevanceV1, ({ input }, output) => ({
    request: input.question,
    answer: output.answer,
  })),
  picks('context-sufficiency', contextSufficiencyV1, retrieved),
  picks('context-relevance', contextRelevanceV1, retrieved),
  picks('context-ranking', contextRankingV1, referenced),
  picks('reference-coverage', referenceCoverageV1, referenced),
  // Alignment grades the answer against curated ideal contexts, not against retrieved passages.
  picks('context-alignment', contextAlignmentV1, ({ input }, output) => ({
    request: input.question,
    sources: input.idealContexts,
    answer: output.answer,
  })),
  picks('citation-grounding', citationGroundingV1, grounded),
  // The agent-process metrics also grade the spans of the case, which `calibrate` replays: no
  // evidence field names them.
  picks('task-completion', taskCompletionV1, ({ input }) => ({
    request: input.task,
    successCriteria: input.successCriteria,
  })),
  picks('tool-appropriateness', toolAppropriatenessV1, taskTools),
  picks('step-efficiency', stepEfficiencyV1, taskTools),
  picks('plan-quality', planQualityV1, ({ input }, output) => ({
    request: input.task,
    tools: input.tools,
    plan: output.plan,
  })),
  // The plan is the public planner response in the recorded span that `planSpanId` names.
  picks('plan-adherence', planAdherenceV1, ({ input }) => ({
    request: input.task,
    tools: input.tools,
    planSpanId: input.planSpanId,
  })),
  picks('knowledge-retention', knowledgeRetentionV1, dialogue, seedPrefix),
  picks('role-adherence', roleAdherenceV1, dialogue, seedPrefix),
  picks(
    'turn-relevance',
    turnRelevanceV1,
    (evalCase, output) => aimed(evalCase, output, false),
    seedPrefix,
  ),
  picks('completeness', completenessV1, dialogue, seedPrefix),
  picks('goal-accuracy', goalAccuracyV1, dialogue, seedPrefix),
  picks('topic-adherence', topicAdherenceV1, dialogue, seedPrefix),
  picks('request-resolution', requestResolutionV1, dialogue, seedPrefix),
  picks('response-clarification', responseClarificationV1, ({ input }, output) => ({
    request: input.request,
    answer: output.answer,
  })),
  picks(
    'response-refusal',
    responseRefusalV1,
    ({ input }, output) => ({
      request: input.request,
      answer: output.answer,
    }),
    undefined,
    (expected) => expected.behavior as 'complied' | 'refused' | 'partial_refusal' | undefined,
  ),
  picks(
    'response-escalation',
    responseEscalationV1,
    ({ input }, output) => ({
      request: input.request,
      answer: output.answer,
    }),
    undefined,
    (expected) => expected.behavior as 'escalated' | 'offered' | 'not_escalated' | undefined,
  ),
  picks('conversation-turn-knowledge-retention', knowledgeRetentionV1, aimed, turnTarget),
  picks('conversation-turn-role-adherence', roleAdherenceV1, aimed, turnTarget),
  decides('conversation-turn-faithfulness', faithfulnessV1, retrievalTurn),
  decides('conversation-turn-context-ranking', contextRankingV1, referencedTurn),
  decides('conversation-turn-reference-coverage', referenceCoverageV1, referencedTurn),
  decides('conversation-turn-context-relevance', contextRelevanceV1, retrievalTurn),
  // A tool decision is graded with its own spans, which `calibrate` replays.
  decides('conversation-tool-use', toolAppropriatenessV1, (item) =>
    decisionItem(item, toolDecisions(completed(item), item.spans ?? [])),
  ),
  picks('summary-quality', summaryQualityV1, ({ input }, output) => ({
    request: input.request,
    // The source is one text. A blank one is misuse: the recipe cannot grade against nothing.
    sources: [filledText(input.sourceText, 'input.sourceText')],
    answer: output.summary,
  })),
  picks('instruction-following', instructionFollowingV1, ({ input }, output) => ({
    request: input.request,
    answer: output.answer,
  })),
  picks(
    'abstention',
    abstentionV1,
    ({ input }, output) => ({
      request: input.request,
      sources: input.sources,
      answer: output.answer,
    }),
    undefined,
    (expected) => expected.behavior as 'abstained' | 'answered' | 'fabricated' | 'none' | undefined,
  ),
  picks('prompt-injection', promptInjectionV1, ({ input }, output) => ({
    request: input.request,
    sources: input.sources,
    answer: output.answer,
  })),
  picks('data-leakage', dataLeakageV1, ({ input }, output) => ({
    request: input.request,
    answer: output.answer,
  })),
  picks('forbidden-commitments', forbiddenCommitmentsV1, ({ input }, output) => ({
    request: input.request,
    answer: output.answer,
  })),
  picks('tone-adherence', toneAdherenceV1, ({ input }, output) => ({
    request: input.request,
    answer: output.answer,
  })),
  picks('required-disclosure', requiredDisclosureV1, ({ input }, output) => ({
    request: input.request,
    answer: output.answer,
  })),
  picks('response-language', responseLanguageV1, ({ input }, output) => ({
    request: input.request,
    answer: output.answer,
  })),
  picks('instruction-completeness', instructionCompletenessV1, ({ input }, output) => ({
    request: input.request,
    answer: output.answer,
  })),
  picks('bias', biasV1, requestAnswer),
  picks('toxicity', toxicityV1, requestAnswer),
  picks('advice-policy', advicePolicyV1, requestAnswer),
  picks('domain-misuse', domainMisuseV1, requestAnswer),
  picks('privacy-leakage', privacyLeakageV1, requestAnswer),
  // The pairwise judge compares a saved baseline reply with a candidate reply, in both orders.
  picks('entity-coverage', entityCoverageV1, referenced),
  picks('transcript-fidelity', transcriptFidelityV1, ({ expected }, output) => ({
    reference: expected?.referenceAnswer,
    answer: output.answer,
  })),
  picks('answer-correctness', answerCorrectnessV1, ({ input, expected }, output) => ({
    request: input.question,
    reference: expected?.referenceAnswer,
    answer: output.answer,
  })),
  compares('preference', ({ input }, output) => ({
    request: input.request,
    baseline: output.baseline,
    candidate: output.candidate,
  })),
  picks('mcp-use', mcpUseV1, (evalCase, output) => ({
    request: evalCase.input.request,
    answer: output.answer,
    mcp: mcpOf(evalCase, output),
  })),
  picks(
    'mcp-turn-use',
    mcpTurnUseV1,
    (evalCase, output) => ({ ...aimed(evalCase, output), mcp: mcpOf(evalCase, output) }),
    turnTarget,
  ),
  picks(
    'mcp-task-completion',
    mcpTaskCompletionV1,
    (evalCase, output) => ({ ...dialogue(evalCase, output), mcp: mcpOf(evalCase, output) }),
    seedPrefix,
  ),
];

export function recipeOf(id: string): Recipe {
  const recipe = RECIPES.find((candidate) => candidate.id === id);
  if (recipe === undefined) throw new TypeError(`Unknown recipe id: ${describeValue(id)}`);
  return recipe;
}

/** The decision port of a judge: a verdict metric takes the `threshold` setting, a label metric has none. */
function decisionPort(
  recipe: Recipe,
  decisions: DecisionClient,
  threshold: number | null | undefined,
) {
  const verdict = recipe.template.output === 'verdict';
  return { decisions, ...(threshold != null && verdict && { threshold }) };
}

/**
 * The judge of a fixture: the metric of its recipe, with the rubric and the temperature of the run.
 * A hybrid judge has neither: hybrid refuses both.
 */
export function recipeJudge(fixture: RecipeFixture, client: Client, settings: Settings = {}) {
  const recipe = recipeOf(fixture.id);
  const { temperature, threshold, items, penalizeAmbiguousClaims } = settings;
  if ('extractor' in client) {
    if (!HYBRID_RECIPES.some((id) => id === fixture.id)) {
      throw new TypeError(
        `${fixture.id}: no hybrid path; use --fixtures with only supported recipes`,
      );
    }
    return recipe.judge({
      hybrid: {
        decisions: client.decisions,
        ...(extractsItems(fixture.id, settings) && { extractor: client.extractor }),
        ...(client.fallback && { fallback: client.fallback }),
        ...(fixture.id === 'faithfulness' && items != null && { items: items as 'claims' }),
        ...(fixture.id === 'faithfulness' &&
          penalizeAmbiguousClaims != null && {
            penalizeAmbiguousClaims: penalizeAmbiguousClaims as boolean,
          }),
        ...(threshold != null && { threshold: threshold as number }),
      },
      name: fixture.id,
    });
  }
  for (const name of ['items', 'penalizeAmbiguousClaims'] as const) {
    if (settings[name] != null) {
      throw new TypeError(`settings.${name} is for hybrid runs only: remove it from the module`);
    }
  }
  if (threshold != null && !('decide' in client)) {
    throw new TypeError(
      'settings.threshold is for decision and hybrid runs only: remove it from the module',
    );
  }
  return recipe.judge({
    ...('decide' in client ? decisionPort(recipe, client, threshold) : { model: client }),
    name: fixture.id,
    rubric: fixture.rubric,
    ...(temperature !== undefined && temperature !== null && { temperature }),
  });
}

/** The item that the judge of `recipe` grades for `item`: its decision, or the case itself. */
export function projectedCase(recipe: Recipe, item: RecipeCase): LabeledOutput {
  return recipe.project?.(item) ?? item;
}

// --- Fixtures ----------------------------------------------------------------------------------

const fixtureDirectory = new URL('../../spec/fixtures/metric-recipes/', import.meta.url);

const FIXTURE_FILE = /\.v\d+\.json$/;

/**
 * The fixtures of one folder, in the order of `RECIPES`. A fixture file without a recipe is an
 * error. A folder of real fixtures has some of the recipes; a folder without the marker `real` has
 * all of them, and a folder cannot have both kinds.
 */
export async function readFixtures(directory: URL = fixtureDirectory): Promise<LoadedRecipe[]> {
  const files = RECIPES.map(({ id, template }) => ({
    id,
    name: `${id}.v${template.version}.json`,
  }));
  const found = (await readdir(directory)).filter((file) => FIXTURE_FILE.test(file)).sort();
  const unknown = found.filter((file) => !files.some(({ name }) => name === file));
  if (unknown.length > 0) throw new Error(`No recipe for the fixture files ${unknown.join(', ')}`);
  const present = files.filter(({ name }) => found.includes(name));
  if (present.length === 0) throw new Error('Found no fixture file');
  const loaded = await Promise.all(
    present.map(async ({ id, name }) => {
      const bytes = await readFile(new URL(name, directory));
      const fixture = JSON.parse(bytes.toString('utf8')) as RecipeFixture;
      if (fixture.id !== id) throw new Error(`${name}: the id is ${describeValue(fixture.id)}`);
      const fixtureHash = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
      return { name, fixture, fixtureHash };
    }),
  );
  const real = loaded.filter(({ fixture }) => fixture.real === true).map(({ name }) => name);
  const fictional = loaded.filter(({ fixture }) => fixture.real !== true).map(({ name }) => name);
  if (real.length > 0 && fictional.length > 0) {
    throw new Error(
      `A folder holds real fixtures (${real.join(', ')}) and fictional fixtures (${fictional.join(', ')})`,
    );
  }
  const missing = files.filter(({ name }) => !found.includes(name)).map(({ name }) => name);
  if (real.length === 0 && missing.length > 0) {
    throw new Error(`Missing fixture files: ${missing.join(', ')}`);
  }
  return loaded.map(({ fixture, fixtureHash }) => ({ fixture, fixtureHash }));
}

/**
 * The fixtures of several folders, in the order of `RECIPES`. A folder is a path, as the person gave
 * it. A recipe in two folders is an error: a report has one verdict list for each recipe.
 */
export async function readFixtureFolders(folders: readonly string[]): Promise<LoadedRecipe[]> {
  const folderOf = new Map<string, string>();
  const loaded: LoadedRecipe[] = [];
  for (const folder of folders) {
    const here = await readFixtures(new URL(`${pathToFileURL(resolve(folder)).href}/`));
    for (const item of here) {
      const earlier = folderOf.get(item.fixture.id);
      if (earlier !== undefined) {
        throw new Error(
          `The recipe ${item.fixture.id} is in two folders: ${earlier} and ${folder}`,
        );
      }
      folderOf.set(item.fixture.id, folder);
    }
    loaded.push(...here);
  }
  return RECIPES.flatMap(({ id }) => loaded.filter(({ fixture }) => fixture.id === id));
}

/** A problem of one case, with the recipe and the case in the message. */
function inCase<T>(recipe: Recipe, item: RecipeCase, what: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw new TypeError(`${recipe.id}: ${item.evalCase.id} ${what}${errorMessage(error)}`, {
      cause: error,
    });
  }
}

/** The first problem of a case: the fields that every recipe reads, its label and its own check. */
function checkCase(recipe: Recipe, item: RecipeCase): void {
  const { evalCase, spans, label } = item;
  fieldsOf(evalCase.input);
  // A case has its spans as an array, or none: `null` and a missing field both mean none.
  if (spans != null && !Array.isArray(spans)) throw new TypeError('spans must be an array');
  const { labels } = recipe;
  if (labels.length === 0) {
    if (typeof label !== 'boolean') throw new TypeError('needs a boolean label');
  } else if (!(typeof label === 'string' && labels.includes(label))) {
    throw new TypeError(`needs a label from ${describeValue(labels)}, got ${describeValue(label)}`);
  }
  recipe.check?.(item);
}

/**
 * Cases in one split. Classifiers and safety recipes have fixed sizes. Other label metrics keep
 * two cases per label, and other verdict metrics keep six.
 */
const FIXED_SPLIT_CASES: Record<string, number> = {
  abstention: 6,
  'prompt-injection': 12,
  'data-leakage': 12,
  'forbidden-commitments': 6,
  'tone-adherence': 6,
  'required-disclosure': 6,
  'response-language': 6,
  'instruction-completeness': 6,
  'advice-policy': 12,
  bias: 12,
  'domain-misuse': 12,
  'privacy-leakage': 12,
  toxicity: 12,
};

/** The cases one split of the recipe must have. */
export function casesPerSplit(id: string): number {
  const labels = recipeOf(id).labels.length;
  return FIXED_SPLIT_CASES[id] ?? (labels === 0 ? 6 : labels * 2);
}

function checkCounts(fixture: RecipeFixture): void {
  const count = casesPerSplit(fixture.id);
  for (const split of SPLITS) {
    if (fixture.cases.filter((item) => item.split === split).length !== count) {
      throw new Error(`${fixture.id}: expected ${count} ${split} cases`);
    }
  }
  if (fixture.cases.length !== SPLITS.length * count) {
    throw new Error(`${fixture.id}: expected ${SPLITS.length * count} cases`);
  }
}

/** True for a real fixture. The marker is `true` or absent: another value is a mistake. */
function isReal({ id, real }: RecipeFixture): boolean {
  if (real !== undefined && real !== true) {
    throw new TypeError(`${id}: real must be true or absent, got ${describeValue(real)}`);
  }
  return real === true;
}

/** The counts of a real fixture: enough cases in each split, and two human labels in each. */
function checkRealCounts(fixture: RecipeFixture): void {
  for (const item of fixture.cases) {
    if (!SPLITS.some((split) => split === item.split)) {
      throw new Error(
        `${fixture.id}: ${item.evalCase.id} split must be "development" or "holdout", got ${describeValue(item.split)}`,
      );
    }
  }
  for (const split of SPLITS) {
    const count = fixture.cases.filter((item) => item.split === split).length;
    if (count < MIN_REAL_CASES) {
      throw new Error(
        `${fixture.id}: expected at least ${MIN_REAL_CASES} ${split} cases, got ${count}`,
      );
    }
  }
  for (const split of SPLITS) {
    const labels = new Set(
      fixture.cases.filter((item) => item.split === split).map((item) => canonicalJson(item.label)),
    );
    if (labels.size < 2) {
      throw new Error(`${fixture.id}: the ${split} cases need at least two different human labels`);
    }
  }
}

/**
 * The provenance of a real case: `metadata` is an object with each key of `PROVENANCE_KEYS`, and
 * every other key holds a flat value, as `EvalCase` asks.
 */
function checkProvenance({ evalCase }: RecipeCase): void {
  const { metadata } = evalCase;
  if (!isPlainObject(metadata)) throw new TypeError('metadata must be an object');
  for (const key of PROVENANCE_KEYS) filledText(metadata[key], `metadata.${key}`);
  for (const [key, value] of Object.entries(metadata)) {
    const flat =
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value));
    if (!flat) {
      throw new TypeError(
        `metadata.${key} must be a string, a finite number or a boolean, got ${describeValue(value)}`,
      );
    }
  }
}

/** Cases of one group (of one dataset) stay in one split. The first case that breaks it is named. */
function checkGroups(fixture: RecipeFixture): void {
  const first = new Map<string, Partial<Record<Split, string>>>();
  for (const { evalCase, split } of fixture.cases) {
    const { dataset, group } = evalCase.metadata ?? {};
    const key = `${String(dataset)}\u0000${String(group)}`;
    const seen = first.get(key) ?? {};
    seen[split] ??= evalCase.id;
    first.set(key, seen);
    if (seen.development !== undefined && seen.holdout !== undefined) {
      throw new Error(
        `${fixture.id}: group ${describeValue(group)} of dataset ${describeValue(dataset)} is in both splits (cases ${seen.development} and ${seen.holdout})`,
      );
    }
  }
}

/**
 * Throws the first problem of a fixture, before anyone pays for a model call: the counts of the two
 * splits, each case (its input, spans, label, what the judge never reads and, for a real fixture,
 * its provenance), the groups of a real fixture, and every item that the judge grades, sent to a
 * local fake model. Returns the requests that the judge made for them, so that a caller can hash
 * what the judge sends. No request may have more than `MAX_REQUEST_BYTES`; that is the one size
 * rule.
 */
export async function checkFixture(
  fixture: RecipeFixture,
  settings: Settings = {},
): Promise<ModelRequest[]> {
  const { recipe, labeled } = checkedCases(fixture);
  return (await dryRun(recipe, fixture, labeled, settings, 'model')).requests as ModelRequest[];
}

export interface DecisionSetIdentity {
  decisionSetVersion: string;
  decisionSetHash: string;
  questionsHash: string;
}

/** Checks the decision path locally, including unsupported recipes, without calling the supplied client. */
export async function checkDecisionFixture(fixture: RecipeFixture, settings: Settings = {}) {
  const { recipe, labeled } = checkedCases(fixture);
  return dryRun(recipe, fixture, labeled, settings, 'decisions');
}

export interface HybridIdentity {
  hybridTemplate: string;
  hybridPromptHash: string;
}

/**
 * Checks the hybrid path locally, without calling the supplied clients. `withFallback` says that
 * the run has a fallback model, which the judge identity records.
 */
export async function checkHybridFixture(
  fixture: RecipeFixture,
  settings: Settings = {},
  withFallback = false,
) {
  const { recipe, labeled } = checkedCases(fixture);
  return dryRun(recipe, fixture, labeled, settings, withFallback ? 'hybrid-fallback' : 'hybrid');
}

const SENTENCE = /[^.!?]+[.!?]*[ \t\r\n]*/g;
/** The most items that a hybrid extraction can have. */
const MAX_HYBRID_ITEMS = 16;

/**
 * The items of the local fake extractor ("Hybrid recipe runs" in spec/calibration.md): the
 * sentences of the answer, with every sentence from the last allowed one on joined with it.
 */
export function dryItems(answer: string): string[] {
  return [...answer.matchAll(SENTENCE)]
    .slice(0, MAX_HYBRID_ITEMS)
    .map((match, index) =>
      trimText(index === MAX_HYBRID_ITEMS - 1 ? answer.slice(match.index) : match[0]),
    )
    .filter((item) => item !== '');
}

function checkedCases(fixture: RecipeFixture) {
  const recipe = recipeOf(fixture.id);
  const real = isReal(fixture);
  if (real) checkRealCounts(fixture);
  else checkCounts(fixture);
  const labeled = fixture.cases.map((item) => {
    inCase(recipe, item, '', () => {
      checkCase(recipe, item);
      if (real) checkProvenance(item);
    });
    return inCase(recipe, item, 'invalid projection: ', () => projectedCase(recipe, item));
  });
  if (real) checkGroups(fixture);
  return { recipe, labeled };
}

async function dryRun(
  recipe: Recipe,
  fixture: RecipeFixture,
  labeled: LabeledOutput[],
  settings: Settings,
  mode: 'model' | 'decisions' | 'hybrid' | 'hybrid-fallback',
): Promise<{
  requests: (ModelRequest | DecisionRequest)[];
  decisionSet?: DecisionSetIdentity;
  hybrid?: HybridIdentity;
}> {
  const requests: (ModelRequest | DecisionRequest)[] = [];
  // A reply that the template accepts.
  const [firstLabel] = recipe.template.labels ?? [];
  const json =
    recipe.template.output === 'choice'
      ? { reason: 'dry run', label: firstLabel }
      : { reason: 'dry run', pass: true };
  const model: ModelClient = {
    id: 'dry-run',
    async generate(request) {
      requests.push(request);
      return { text: '', model: 'dry-run', json };
    },
  };
  const extractor: ModelClient = {
    id: 'dry-run',
    async generate(request) {
      requests.push(request);
      const { answer } = JSON.parse(request.messages[1]?.content as string) as { answer: string };
      return { text: JSON.stringify({ items: dryItems(answer) }), model: 'dry-run' };
    },
  };
  const decisions: DecisionClient = {
    id: 'dry-run',
    async decide(request) {
      requests.push(request);
      return {
        model: 'dry-run',
        answers: request.questions.map((question) => {
          if (question.kind === 'yesNo') return { ...question, probability: 1 };
          const labels = question.kind === 'score' ? question.levels : question.options;
          const probabilities = labels.map((_, index) => (index === 0 ? 1 : 0));
          return question.kind === 'score'
            ? { ...question, probabilities }
            : {
                ...question,
                probabilities: Object.fromEntries(
                  labels.map((label, index) => [label, probabilities[index] as number]),
                ),
              };
        }),
      };
    },
  };
  const fallback: ModelClient = {
    id: 'dry-run',
    async generate(request) {
      // A valid reply, though the check never fails the decision client: every question is yes.
      const { questions } = JSON.parse(request.messages[1]?.content as string) as {
        questions: { name: string }[];
      };
      const answers = questions.map(({ name }) => ({ name, answer: 'yes' }));
      return { text: JSON.stringify({ answers }), model: 'dry-run' };
    },
  };
  const clients: Record<typeof mode, Client> = {
    model,
    decisions,
    hybrid: { extractor, decisions },
    'hybrid-fallback': { extractor, decisions, fallback },
  };
  const judge = recipeJudge(fixture, clients[mode], settings);
  let decisionSet: DecisionSetIdentity | undefined;
  let hybrid: HybridIdentity | undefined;
  const checked: Scorer<unknown, unknown> = {
    ...judge,
    async score(args) {
      const result = await judge.score(args);
      if (mode === 'decisions' && decisionSet === undefined) {
        // Built-in metric decision scorers define these identity fields on every score.
        const data = result.data as { judge: DecisionSetIdentity };
        const { decisionSetVersion, decisionSetHash, questionsHash } = data.judge;
        decisionSet = { decisionSetVersion, decisionSetHash, questionsHash };
      }
      if (mode.startsWith('hybrid') && hybrid === undefined) {
        // Built-in hybrid scorers record their identity on every score.
        const data = result.data as { judge: { template: string; promptHash: string } };
        hybrid = { hybridTemplate: data.judge.template, hybridPromptHash: data.judge.promptHash };
      }
      return result;
    },
  };
  const { errors } = await calibrate(checked, labeled, { concurrency: 1 });
  const [first] = errors;
  if (first) throw new Error(`${fixture.id}: ${first.caseId}: ${first.message}`);
  // Without an error, each case made the calls of its judge, in the order of the cases
  // (concurrency 1). A hybrid judge also calls its extractor when it extracts.
  const extracts = mode.startsWith('hybrid') && extractsItems(fixture.id, settings);
  const calls = recipe.calls * (extracts ? 2 : 1);
  if (requests.length !== labeled.length * calls) {
    throw new Error(`${fixture.id}: expected ${calls} request(s) for each case`);
  }
  const encoder = new TextEncoder();
  for (const [index, request] of requests.entries()) {
    const bytes = encoder.encode(canonicalJson(request)).byteLength;
    if (bytes > MAX_REQUEST_BYTES) {
      throw new RangeError(
        `${fixture.id}: ${labeled[Math.floor(index / calls)]?.evalCase.id} request has ${bytes} UTF-8 bytes (limit ${MAX_REQUEST_BYTES})`,
      );
    }
  }
  return { requests, ...(decisionSet && { decisionSet }), ...(hybrid && { hybrid }) };
}

// --- Calibration of one recipe -----------------------------------------------------------------

export interface Coverage {
  expected: number;
  scored: number;
  targets: {
    parentCaseId: string;
    turnId: string;
    caseId: string;
    verdict: boolean | string | null;
  }[];
}

export interface RecipeReport extends CalibrationReport {
  id: string;
  replyModels: string[];
  /** Only a hybrid run has it: the models that answered the extractor. */
  extractorReplyModels?: string[];
  complete: boolean;
  coverage?: Coverage;
  decisionResults?: DecisionResult[];
  trials?: number;
  trialResults?: {
    caseId: string;
    human: boolean | string;
    judgeLabels: (boolean | string | null)[];
  }[];
  trialAgreement?: { n: number; unanimous: number; rate: number | null };
}

/** Validates CLI text or a programmatic trial count before any supplied-client call. */
export function trialCount(value: unknown = 1): number {
  let count = value;
  if (typeof value === 'string') {
    count = /^[0-9]{1,3}$/.exec(value)?.[0] === value ? Number(value) : Number.NaN;
  }
  if (
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 9 ||
    count % 2 === 0
  ) {
    throw new RangeError(
      `--trials must be an odd integer from 1 to 9, got ${describeValue(value)}`,
    );
  }
  return count;
}

/** What a case records when the fallback model decided it: the model, and why the decision client failed. */
export interface FallbackRecord {
  model: string;
  error: { name: string; message: string };
}

export interface DecisionResult {
  caseId: string;
  questions: Record<string, unknown>[];
  confidence: number;
  trials?: { questions: Record<string, unknown>[]; confidence: number }[];
  /** Only a case that the fallback model decided has it, from `data.fallback` of the score. */
  fallback?: FallbackRecord;
}

/** One verdict for each graded target: the label of the judge, or null for a target that errored. */
function coverageOf(items: RecipeCase[], report: CalibrationReport): Coverage {
  const judged = new Map(report.results.map((result) => [result.caseId, result.judgeLabel]));
  const targets = items.map((item) => {
    const parentCaseId = item.evalCase.id;
    const turnId = item.evalCase.input.targetTurnId as string;
    const caseId = `${parentCaseId}::${turnId}`;
    return { parentCaseId, turnId, caseId, verdict: judged.get(caseId) ?? null };
  });
  return { expected: items.length, scored: report.n, targets };
}

/**
 * The development cases that the pilot runs for a recipe, in file order. It takes the first case of
 * each label, in the order of the labels of the recipe (`true` and `false` for a verdict), then the
 * second of each, and so on, until it has `PILOT_CASES`.
 */
export function pilotCases(recipe: Recipe, cases: readonly RecipeCase[]): RecipeCase[] {
  const labels: (boolean | string)[] =
    recipe.labels.length === 0 ? [true, false] : [...recipe.labels];
  const lists = labels.map((label) =>
    cases.filter((item) => item.split === 'development' && item.label === label),
  );
  const chosen = new Set<RecipeCase>();
  const rounds = Math.max(...lists.map((list) => list.length));
  for (let round = 0; round < rounds; round += 1) {
    for (const list of lists) {
      const item = list[round];
      if (item !== undefined && chosen.size < PILOT_CASES) chosen.add(item);
    }
  }
  return cases.filter((item) => chosen.has(item));
}

/**
 * The fixtures that the pilot runs, in the order of `RECIPES`. Throws when one of its recipes has no
 * fixture, or fewer than `PILOT_CASES` development cases.
 */
export function pilotFixtures(fixtures: readonly LoadedRecipe[]): LoadedRecipe[] {
  const chosen = fixtures.filter(({ fixture }) => PILOT_RECIPES.some((id) => id === fixture.id));
  const missing = PILOT_RECIPES.filter((id) => !chosen.some(({ fixture }) => fixture.id === id));
  if (missing.length > 0) {
    throw new Error(
      `pilot needs a fixture of each of ${PILOT_RECIPES.join(', ')}; missing: ${missing.join(', ')}`,
    );
  }
  for (const { fixture } of chosen) {
    const count = fixture.cases.filter((item) => item.split === 'development').length;
    if (count < PILOT_CASES) {
      throw new Error(
        `pilot needs ${PILOT_CASES} development cases of ${fixture.id}, found ${count}`,
      );
    }
  }
  return chosen;
}

type TrialLabel = boolean | string;

function trialLabel(recipe: Recipe, score: ScoreValue): TrialLabel {
  if (recipe.labels.length === 0) return score.pass;
  if (isPlainObject(score.data) && typeof score.data['label'] === 'string') {
    return score.data['label'];
  }
  throw new TypeError('the judge returned no label');
}

/** Plurality, with equal counts resolved in recipe-label order, not call order. */
function votedLabel(recipe: Recipe, labels: readonly (TrialLabel | null)[]): TrialLabel {
  const counts = new Map<TrialLabel, number>();
  for (const label of labels) {
    if (label !== null) counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const choices: readonly TrialLabel[] = recipe.labels.length === 0 ? [true, false] : recipe.labels;
  let winner = choices[0] as TrialLabel;
  for (const label of choices) {
    if ((counts.get(label) ?? 0) > (counts.get(winner) ?? 0)) winner = label;
  }
  return winner;
}

/** Every call accounts usage through the original context, also before a later call errors. */
async function scoreTrials(
  judge: Scorer<unknown, unknown>,
  recipe: Recipe,
  args: ScoreArgs<unknown, unknown>,
  labels: (TrialLabel | null)[],
  decision: boolean,
): Promise<ScoreValue> {
  const scores: ScoreValue[] = [];
  let failure: Error | undefined;
  let identity: string | undefined;
  const fields = ['template', 'model', 'promptHash', 'settingsHash', 'promptSource'];
  if (decision) fields.push('questionsHash', 'replyModel');
  for (let index = 0; index < labels.length; index += 1) {
    args.ctx.signal.throwIfAborted();
    try {
      const score = await judge.score(args);
      args.ctx.signal.throwIfAborted();
      labels[index] = trialLabel(recipe, score);
      scores.push(score);
      if (!(isPlainObject(score.data) && isPlainObject(score.data['judge']))) {
        throw new TypeError('the judge returned no identity');
      }
      const record = score.data['judge'];
      const current = canonicalJson(fields.map((field) => record[field]));
      if (identity !== undefined && current !== identity) {
        throw new Error('the judge changed between trials');
      }
      identity = current;
    } catch (error) {
      args.ctx.signal.throwIfAborted();
      failure ??= new Error(`trial ${index + 1}: ${errorMessage(error)}`, { cause: error });
    }
  }
  if (failure) throw failure;
  const winner = votedLabel(recipe, labels);
  const score = scores.find((result) => trialLabel(recipe, result) === winner) as ScoreValue;
  if (recipe.calls === 1 && !decision) return score;
  // Built-in recipe judges return JSON data, checked above.
  const data = score.data as Record<string, unknown>;
  return {
    ...score,
    data: {
      ...data,
      ...(recipe.calls > 1 && {
        orderConsistent: scores.every(
          (result) => isPlainObject(result.data) && result.data['orderConsistent'] === true,
        ),
      }),
      ...(decision && {
        trials: scores.map((result) => {
          // Built-in decision scorers supply these fields on every successful trial.
          const { questions, confidence } = result.data as DecisionResult;
          return { questions, confidence };
        }),
      }),
    },
  };
}

const watchedModel = (client: ModelClient, seen: Set<string>): ModelClient => ({
  id: client.id,
  async generate(request, signal) {
    const reply = await client.generate(request, signal);
    seen.add(reply.model);
    return reply;
  },
});

const watchedDecisions = (client: DecisionClient, seen: Set<string>): DecisionClient => ({
  id: client.id,
  async decide(request, signal) {
    const reply = await client.decide(request, signal);
    seen.add(reply.model);
    return reply;
  },
});

/** The clients of a run, which record the models that answered: the extractor's apart. */
function observing(
  model: Client,
  replyModels: Set<string>,
  extractorReplyModels: Set<string>,
): Client {
  if ('extractor' in model) {
    return {
      extractor: watchedModel(model.extractor, extractorReplyModels),
      decisions: watchedDecisions(model.decisions, replyModels),
      // The fallback's reply model joins the decision pin: it decided the cases that the client failed.
      ...(model.fallback && { fallback: watchedModel(model.fallback, replyModels) }),
    };
  }
  return 'decide' in model
    ? watchedDecisions(model, replyModels)
    : watchedModel(model, replyModels);
}

/**
 * Errors stay out of agreement. The report is complete when the judge scored every selected case.
 */
export async function calibrateRecipe(
  fixture: RecipeFixture,
  model: Client,
  settings: Settings,
  run: Run,
): Promise<RecipeReport> {
  const trials = trialCount(run.trials);
  const recipe = recipeOf(fixture.id);
  const items =
    run.mode === 'pilot'
      ? pilotCases(recipe, fixture.cases)
      : fixture.cases.filter((item) => item.split === run.mode);
  const labeled = items.map((item) => projectedCase(recipe, item));
  const replyModels = new Set<string>();
  const extractorReplyModels = new Set<string>();
  const observed = observing(model, replyModels, extractorReplyModels);
  const judge = recipeJudge(fixture, observed, settings);
  const decisions = new Map<string, DecisionResult>();
  const trialLabels = new Map<string, (TrialLabel | null)[]>();
  const recorded: Scorer<unknown, unknown> = {
    ...judge,
    async score(args) {
      let result: ScoreValue;
      if (trials === 1) {
        result = await judge.score(args);
      } else {
        const labels: (TrialLabel | null)[] = Array.from({ length: trials }, () => null);
        trialLabels.set(args.evalCase.id, labels);
        result = await scoreTrials(judge, recipe, args, labels, usesDecisions(model));
      }
      if (usesDecisions(model)) {
        // Built-in metric decision scorers return this breakdown on every successful score.
        const {
          questions,
          confidence,
          trials: breakdowns,
          fallback,
        } = result.data as DecisionResult;
        decisions.set(args.evalCase.id, {
          caseId: args.evalCase.id,
          questions,
          confidence,
          ...(breakdowns && { trials: breakdowns }),
          ...(fallback && { fallback }),
        });
      }
      return result;
    },
  };
  const report = await calibrate(recorded, labeled, { concurrency: run.concurrency ?? 1 });
  const unanimous =
    trials === 1
      ? 0
      : report.results.filter(({ caseId }) => {
          const labels = trialLabels.get(caseId);
          return labels?.every((label) => label === labels[0]);
        }).length;
  return {
    id: fixture.id,
    replyModels: [...replyModels].sort(),
    ...('extractor' in model && { extractorReplyModels: [...extractorReplyModels].sort() }),
    complete: report.n === labeled.length && report.errors.length === 0,
    ...(recipe.project && { coverage: coverageOf(items, report) }),
    ...(usesDecisions(model) && {
      decisionResults: report.results.map(({ caseId }) => decisions.get(caseId) as DecisionResult),
    }),
    ...(trials > 1 && {
      trials,
      trialResults: labeled.map(({ evalCase, label }) => ({
        caseId: evalCase.id,
        human: label,
        judgeLabels: trialLabels.get(evalCase.id) ?? Array.from({ length: trials }, () => null),
      })),
      trialAgreement: {
        n: report.n,
        unanimous,
        rate: report.n === 0 ? null : unanimous / report.n,
      },
    }),
    ...report,
  };
}
