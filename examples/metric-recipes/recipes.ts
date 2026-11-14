// The metric recipes. One table says which template each recipe uses, which evidence it selects and
// how a fixture of it is projected and checked. This module takes no argv and writes no file:
// calibrate.ts is the command that uses it, and the tests import it.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import type { EvalCase, ModelClient, ModelRequest, Span } from '@trialkit/core';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
  trimText,
} from '@trialkit/core/util';
import {
  answerRelevanceV2,
  type CalibrationReport,
  type Conversation,
  calibrate,
  citationGroundingV2,
  completenessV2,
  contextAlignmentV2,
  contextRankingV2,
  contextRelevanceV2,
  contextSufficiencyV2,
  faithfulnessV2,
  goalAccuracyV2,
  instructionFollowingV2,
  type JudgeTemplate,
  knowledgeRetentionV2,
  type LabeledOutput,
  type Metric,
  metricJudge,
  planAdherenceV2,
  planQualityV2,
  type ReferencedRetrievalTurn,
  type RetrievalTurn,
  referenceCoverageV2,
  retrievalTurns,
  roleAdherenceV2,
  type Scorer,
  stepEfficiencyV2,
  summaryQualityV2,
  type Tool,
  taskCompletionV2,
  toolAppropriatenessV2,
  toolDecisions,
  topicAdherenceV2,
  turnRelevanceV2,
} from '@trialkit/judge';

/** The most UTF-8 bytes of one request, as `canonicalJson` writes it. */
export const MAX_REQUEST_BYTES = 64 * 1024;
const SPLITS = ['development', 'holdout'] as const;
const CASES_PER_SPLIT = 6;

export type Split = (typeof SPLITS)[number];
/** Flat JSON that the person who runs the command supplies; `temperature` also goes to each judge. */
export type Settings = Record<string, unknown> & { temperature?: number | null };

interface RecipeInput {
  question?: string;
  request?: string;
  sourceText?: string;
  idealContexts?: string[];
  task?: string;
  tools?: Tool[];
  planSpanId?: string;
  successCriteria?: string[];
  conversation?: Conversation;
  targetTurnId?: string;
}

interface RecipeOutput {
  answer?: string;
  retrievedContexts?: string[];
  plan?: string;
  summary?: string;
  conversation?: Conversation;
}

export interface RecipeFixture {
  id: string;
  rubric: string;
  cases: RecipeCase[];
}

export type RecipeCase = LabeledOutput<RecipeInput, RecipeOutput> & {
  split: Split;
  rationale: string;
  spans?: Span[];
};

export interface LoadedRecipe {
  fixture: RecipeFixture;
  fixtureHash: string;
}

type Judge = Scorer<RecipeInput, RecipeOutput>;
type Case = EvalCase<RecipeInput>;

/** What every judge of a recipe is made with. */
interface Common {
  model: ModelClient;
  name: string;
  rubric: string;
  temperature?: number;
}

export interface Recipe {
  /** The id of the fixture file, and the name of the judge. */
  readonly id: string;
  readonly template: JudgeTemplate;
  /** Selects the evidence that the judge sends, and makes the judge. */
  readonly judge: (common: Common, fixture: RecipeFixture) => Judge;
  /** Only a turn recipe has it: the child case of the decision that `input.targetTurnId` names. */
  readonly project?: (item: RecipeCase) => RecipeCase;
  /** Checks what the judge never reads, such as the seed of a conversation. Throws a problem. */
  readonly check?: (item: RecipeCase) => void;
}

// --- The evidence that a judge selects --------------------------------------------------------

const filled = (value: unknown): value is string =>
  typeof value === 'string' && trimText(value) !== '';

/** A nonblank text, or misuse: the recipe cannot grade a blank one. */
function filledText(value: unknown, name: string): string {
  if (!filled(value)) throw misuseError(`${name} must be a nonblank string`);
  return value;
}

function referenceAnswer(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  const { referenceAnswer: reference } = value;
  return typeof reference === 'string' ? reference : undefined;
}

// --- The judges --------------------------------------------------------------------------------

// A null input has no fields (the type does not admit it, but a dataset can hold it); the judge
// then refuses the missing value as misuse.
const fieldsOf = (input: RecipeInput): RecipeInput => (input as RecipeInput | null) ?? {};
const question = (input: RecipeInput) => fieldsOf(input).question;

const faithfulness = (common: Common): Judge =>
  metricJudge(faithfulnessV2, {
    ...common,
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      sources: output.retrievedContexts,
      answer: output.answer,
    }),
  });

const answerRelevance = (common: Common): Judge =>
  metricJudge(answerRelevanceV2, {
    ...common,
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      answer: output.answer,
    }),
  });

const sufficiency = (common: Common): Judge =>
  metricJudge(contextSufficiencyV2, {
    ...common,
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      sources: output.retrievedContexts,
    }),
  });

const contextRelevance = (common: Common): Judge =>
  metricJudge(contextRelevanceV2, {
    ...common,
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      sources: output.retrievedContexts,
    }),
  });

/** Ranking and coverage grade the retrieved passages against a factual reference answer. */
const againstReference =
  (metric: typeof contextRankingV2 | typeof referenceCoverageV2) =>
  (common: Common): Judge =>
    metricJudge(metric, {
      ...common,
      evidence: ({ input, expected }: Case, output: RecipeOutput) => ({
        request: question(input),
        reference: referenceAnswer(expected),
        sources: output.retrievedContexts,
      }),
    });

/** Alignment grades the answer against curated ideal contexts, not against retrieved passages. */
const alignment = (common: Common): Judge =>
  metricJudge(contextAlignmentV2, {
    ...common,
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      sources: fieldsOf(input).idealContexts,
      answer: output.answer,
    }),
  });

const citations = (common: Common): Judge =>
  metricJudge(citationGroundingV2, {
    ...common,
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      sources: output.retrievedContexts,
      answer: output.answer,
    }),
  });

// Task completion, tool appropriateness, step efficiency and plan adherence also grade the spans
// that the trial recorded. `calibrate` replays the `spans` of each case, so no evidence field names them.
const taskCompletion = (common: Common): Judge =>
  metricJudge(taskCompletionV2, {
    ...common,
    evidence: ({ input }: Case) => {
      const { task, successCriteria } = fieldsOf(input);
      return { request: task, successCriteria };
    },
  });

/** Tool appropriateness and step efficiency grade the spans against the task and its tool menu. */
const withTools =
  (metric: typeof toolAppropriatenessV2 | typeof stepEfficiencyV2) =>
  (common: Common): Judge =>
    metricJudge(metric, {
      ...common,
      evidence: ({ input }: Case) => {
        const { task, tools } = fieldsOf(input);
        return { request: task, tools };
      },
    });

const planQuality = (common: Common): Judge =>
  metricJudge(planQualityV2, {
    ...common,
    evidence: ({ input }: Case, output: RecipeOutput) => {
      const { task, tools } = fieldsOf(input);
      return { request: task, tools, plan: output.plan };
    },
  });

/** The plan is the public planner response in the recorded span that `planSpanId` names. */
const planAdherence = (common: Common): Judge =>
  metricJudge(planAdherenceV2, {
    ...common,
    evidence: ({ input }: Case) => {
      const { task, tools, planSpanId } = fieldsOf(input);
      return { request: task, tools, planSpanId };
    },
  });

/** The metrics of a conversation. A `target` is optional: without it a metric grades every reply. */
type ConversationMetric = Metric<{ conversation: Conversation; target?: string | null }>;

/** Grades the completed conversation of the output, without a `target`. */
const wholeConversation =
  (metric: ConversationMetric) =>
  (common: Common): Judge =>
    metricJudge(metric, {
      ...common,
      evidence: (_case: Case, output: RecipeOutput) => ({ conversation: output.conversation }),
    });

/** Grades the one reply that `input.targetTurnId` names: a recipe of a metric with a `target`. */
const oneReply =
  (metric: ConversationMetric) =>
  (common: Common): Judge =>
    metricJudge(metric, {
      ...common,
      evidence: ({ input }: Case, output: RecipeOutput) => ({
        conversation: output.conversation,
        target: filledText(fieldsOf(input).targetTurnId, 'input.targetTurnId'),
      }),
    });

const summary = (common: Common): Judge =>
  metricJudge(summaryQualityV2, {
    ...common,
    evidence: ({ input }: Case, output: RecipeOutput) => {
      const { request, sourceText } = fieldsOf(input);
      // The source is one text. A blank one is misuse here: the recipe cannot grade against nothing.
      return {
        request,
        sources: [filledText(sourceText, 'input.sourceText')],
        answer: output.summary,
      };
    },
  });

const instructions = (common: Common): Judge =>
  metricJudge(instructionFollowingV2, {
    ...common,
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: fieldsOf(input).request,
      answer: output.answer,
    }),
  });

// --- Turn recipes: the child case of the decision that the target names -------------------------

/** The completed conversation. The judge package refuses a value that is not a valid one. */
const completed = (item: RecipeCase) => item.output.conversation as Conversation;

/** The decision that `input.targetTurnId` names, among the evidence that the package made. */
function decisionOf<T extends { turnId: string }>(item: RecipeCase, found: readonly T[]): T {
  const decision = found.find(({ turnId }) => turnId === item.evalCase.input.targetTurnId);
  if (decision === undefined) throw new TypeError('no matching conversation targets');
  return decision;
}

/** `expected.turns[turnId].referenceAnswer` of each turn. The package refuses a turn without one. */
function referencesOf(expected: unknown): Record<string, string> {
  if (!isPlainObject(expected)) return {};
  const { turns } = expected;
  if (!isPlainObject(turns)) return {};
  return Object.fromEntries(
    Object.entries(turns).flatMap(([turnId, turn]) => {
      const reference = referenceAnswer(turn);
      return reference === undefined ? [] : [[turnId, reference]];
    }),
  );
}

/** The child case of a retrieval turn: its question, its answer, its own passages and reference. */
function retrievalChild(
  item: RecipeCase,
  found: readonly (RetrievalTurn | ReferencedRetrievalTurn)[],
): RecipeCase {
  const turn = decisionOf(item, found);
  const reference = 'reference' in turn ? turn.reference : undefined;
  return {
    ...item,
    evalCase: {
      id: `${item.evalCase.id}::${turn.turnId}`,
      input: { question: turn.request },
      ...(reference !== undefined && { expected: { referenceAnswer: reference } }),
    },
    output: { answer: turn.answer, retrievedContexts: [...turn.sources] },
    spans: [],
  };
}

/** A retrieval turn for the metrics that grade the answer or the passages alone. */
const retrievalTurn = (item: RecipeCase) => retrievalChild(item, retrievalTurns(completed(item)));

/** A retrieval turn with the reference of its turn, for ranking and coverage. */
const referencedTurn = (item: RecipeCase) =>
  retrievalChild(item, retrievalTurns(completed(item), referencesOf(item.evalCase.expected)));

/** The child case of a tool decision, also one without a call: a task, its menu and its own spans. */
function toolChild(item: RecipeCase): RecipeCase {
  const decision = decisionOf(item, toolDecisions(completed(item), item.spans ?? []));
  return {
    ...item,
    evalCase: {
      id: `${item.evalCase.id}::${decision.turnId}`,
      input: { task: decision.request, tools: [...decision.tools] },
    },
    output: {},
    spans: [...decision.spans],
  };
}

// --- Checks of what a judge never reads --------------------------------------------------------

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

function turnTarget(item: RecipeCase): void {
  seedPrefix(item);
  filledText(item.evalCase.input.targetTurnId, 'input.targetTurnId');
}

// --- The table ---------------------------------------------------------------------------------

/** A whole-conversation recipe grades the completed `output.conversation`, every reply of it. */
const conversationRecipe = (id: string, metric: ConversationMetric): Recipe => ({
  id,
  template: metric.template,
  judge: wholeConversation(metric),
  check: seedPrefix,
});

/** A targeted recipe grades the reply that `input.targetTurnId` names, with the `target` of its metric. */
const targetedRecipe = (id: string, metric: ConversationMetric): Recipe => ({
  id,
  template: metric.template,
  judge: oneReply(metric),
  check: turnTarget,
});

/** A turn recipe applies a recipe of the same template to the decision that the target names. */
const turnRecipe = (
  id: string,
  template: JudgeTemplate,
  judge: Recipe['judge'],
  project: NonNullable<Recipe['project']>,
): Recipe => ({ id, template, judge, project, check: turnTarget });

export const RECIPES: readonly Recipe[] = [
  { id: 'faithfulness', template: faithfulnessV2.template, judge: faithfulness },
  { id: 'answer-relevance', template: answerRelevanceV2.template, judge: answerRelevance },
  { id: 'context-sufficiency', template: contextSufficiencyV2.template, judge: sufficiency },
  { id: 'context-relevance', template: contextRelevanceV2.template, judge: contextRelevance },
  {
    id: 'context-ranking',
    template: contextRankingV2.template,
    judge: againstReference(contextRankingV2),
  },
  {
    id: 'reference-coverage',
    template: referenceCoverageV2.template,
    judge: againstReference(referenceCoverageV2),
  },
  { id: 'context-alignment', template: contextAlignmentV2.template, judge: alignment },
  { id: 'citation-grounding', template: citationGroundingV2.template, judge: citations },
  { id: 'task-completion', template: taskCompletionV2.template, judge: taskCompletion },
  {
    id: 'tool-appropriateness',
    template: toolAppropriatenessV2.template,
    judge: withTools(toolAppropriatenessV2),
  },
  {
    id: 'step-efficiency',
    template: stepEfficiencyV2.template,
    judge: withTools(stepEfficiencyV2),
  },
  { id: 'plan-quality', template: planQualityV2.template, judge: planQuality },
  { id: 'plan-adherence', template: planAdherenceV2.template, judge: planAdherence },
  conversationRecipe('knowledge-retention', knowledgeRetentionV2),
  conversationRecipe('role-adherence', roleAdherenceV2),
  conversationRecipe('turn-relevance', turnRelevanceV2),
  conversationRecipe('completeness', completenessV2),
  conversationRecipe('goal-accuracy', goalAccuracyV2),
  conversationRecipe('topic-adherence', topicAdherenceV2),
  targetedRecipe('conversation-turn-knowledge-retention', knowledgeRetentionV2),
  targetedRecipe('conversation-turn-role-adherence', roleAdherenceV2),
  turnRecipe(
    'conversation-turn-faithfulness',
    faithfulnessV2.template,
    faithfulness,
    retrievalTurn,
  ),
  turnRecipe(
    'conversation-turn-context-ranking',
    contextRankingV2.template,
    againstReference(contextRankingV2),
    referencedTurn,
  ),
  turnRecipe(
    'conversation-turn-reference-coverage',
    referenceCoverageV2.template,
    againstReference(referenceCoverageV2),
    referencedTurn,
  ),
  turnRecipe(
    'conversation-turn-context-relevance',
    contextRelevanceV2.template,
    contextRelevance,
    retrievalTurn,
  ),
  turnRecipe(
    'conversation-tool-use',
    toolAppropriatenessV2.template,
    withTools(toolAppropriatenessV2),
    toolChild,
  ),
  { id: 'summary-quality', template: summaryQualityV2.template, judge: summary },
  { id: 'instruction-following', template: instructionFollowingV2.template, judge: instructions },
];

export function recipeOf(id: string): Recipe {
  const recipe = RECIPES.find((candidate) => candidate.id === id);
  if (recipe === undefined) throw new TypeError(`Unknown recipe id: ${describeValue(id)}`);
  return recipe;
}

/** Selects only the fields that the recipe names. */
export function recipeJudge(fixture: RecipeFixture, model: ModelClient, settings: Settings = {}) {
  const recipe = recipeOf(fixture.id);
  const { temperature } = settings;
  return recipe.judge(
    {
      model,
      name: fixture.id,
      rubric: fixture.rubric,
      ...(temperature !== undefined && temperature !== null && { temperature }),
    },
    fixture,
  );
}

/** The case that the judge of `recipe` grades for `item`: its child case, or the case itself. */
export function projectedCase(recipe: Recipe, item: RecipeCase): RecipeCase {
  return recipe.project?.(item) ?? item;
}

// --- Fixtures ----------------------------------------------------------------------------------

const fixtureDirectory = new URL('../../spec/fixtures/metric-recipes/', import.meta.url);

/** The fixture of each recipe, in the order of `RECIPES`. A fixture file without a recipe is an error. */
export async function readFixtures(directory: URL = fixtureDirectory): Promise<LoadedRecipe[]> {
  const files = RECIPES.map(({ id, template }) => ({
    id,
    name: `${id}.v${template.version}.json`,
  }));
  const unknown = (await readdir(directory)).filter(
    (file) => /\.v\d+\.json$/.test(file) && !files.some(({ name }) => name === file),
  );
  if (unknown.length > 0) throw new Error(`No recipe for the fixture files ${unknown.join(', ')}`);
  return Promise.all(
    files.map(async ({ id, name }) => {
      const bytes = await readFile(new URL(name, directory));
      const fixture = JSON.parse(bytes.toString('utf8')) as RecipeFixture;
      if (fixture.id !== id) throw new Error(`${name}: the id is ${describeValue(fixture.id)}`);
      return { fixture, fixtureHash: `sha256:${createHash('sha256').update(bytes).digest('hex')}` };
    }),
  );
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

/** Every recipe reads fields of the input, so the input of a case is an object. */
function checkInput({ evalCase }: RecipeCase): void {
  if (!isPlainObject(evalCase.input)) throw new TypeError('input must be an object');
}

/** A case has its spans as an array, or none: `null` and a missing field both mean none. */
function checkSpans({ spans }: RecipeCase): void {
  if (spans !== undefined && spans !== null && !Array.isArray(spans)) {
    throw new TypeError('spans must be an array');
  }
}

function checkLabel(recipe: Recipe, item: RecipeCase): void {
  const { label } = item;
  if (recipe.template.output === 'verdict') {
    if (typeof label !== 'boolean') throw new TypeError('needs a boolean label');
    return;
  }
  const labels = recipe.template.labels ?? [];
  if (!(typeof label === 'string' && labels.includes(label))) {
    throw new TypeError(`needs a label from ${describeValue(labels)}, got ${describeValue(label)}`);
  }
}

function checkCounts(fixture: RecipeFixture): void {
  for (const split of SPLITS) {
    if (fixture.cases.filter((item) => item.split === split).length !== CASES_PER_SPLIT) {
      throw new Error(`${fixture.id}: expected six ${split} cases`);
    }
  }
  if (fixture.cases.length !== SPLITS.length * CASES_PER_SPLIT) {
    throw new Error(`${fixture.id}: expected twelve cases`);
  }
}

/**
 * Throws the first problem of a fixture, before anyone pays for a model call: the counts of the two
 * splits, that each input is an object, each label, what the judge never reads, and every case that
 * the judge grades, sent to a local fake model. Returns the requests that the judge made for them,
 * so that a caller can hash what the judge sends. No request may have more than
 * `MAX_REQUEST_BYTES`; that is the one size rule.
 */
export async function checkFixture(
  fixture: RecipeFixture,
  settings: Settings = {},
): Promise<ModelRequest[]> {
  const recipe = recipeOf(fixture.id);
  checkCounts(fixture);
  const labeled = fixture.cases.map((item) => {
    inCase(recipe, item, '', () => {
      checkInput(item);
      checkSpans(item);
      checkLabel(recipe, item);
      recipe.check?.(item);
    });
    return inCase(recipe, item, 'invalid projection: ', () => projectedCase(recipe, item));
  });
  return dryRun(recipe, fixture, labeled, settings);
}

async function dryRun(
  recipe: Recipe,
  fixture: RecipeFixture,
  labeled: RecipeCase[],
  settings: Settings,
): Promise<ModelRequest[]> {
  const requests: ModelRequest[] = [];
  // A reply that the template accepts.
  const [label] = recipe.template.labels ?? [];
  const json =
    recipe.template.output === 'choice'
      ? { reason: 'dry run', label }
      : { reason: 'dry run', pass: true };
  const model: ModelClient = {
    id: 'dry-run',
    async generate(request) {
      requests.push(request);
      return { text: '', model: 'dry-run', json };
    },
  };
  const { errors } = await calibrate(recipeJudge(fixture, model, settings), labeled, {
    concurrency: 1,
  });
  const [first] = errors;
  if (first) throw new Error(`${fixture.id}: ${first.caseId}: ${first.message}`);
  // Without an error, each case made one request, in the order of the cases (concurrency 1).
  if (requests.length !== labeled.length) {
    throw new Error(`${fixture.id}: expected one request for each case`);
  }
  const encoder = new TextEncoder();
  for (const [index, request] of requests.entries()) {
    const bytes = encoder.encode(canonicalJson(request)).byteLength;
    if (bytes > MAX_REQUEST_BYTES) {
      throw new RangeError(
        `${fixture.id}: ${labeled[index]?.evalCase.id} request has ${bytes} UTF-8 bytes (limit ${MAX_REQUEST_BYTES})`,
      );
    }
  }
  return requests;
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
  complete: boolean;
  coverage?: Coverage;
}

/** One verdict for each graded target: the label of the judge, or null for a target that errored. */
function coverageOf(items: RecipeCase[], report: CalibrationReport): Coverage {
  const judged = new Map(report.results.map((result) => [result.caseId, result.judge]));
  const targets = items.map((item) => {
    const parentCaseId = item.evalCase.id;
    const turnId = item.evalCase.input.targetTurnId as string;
    const caseId = `${parentCaseId}::${turnId}`;
    return { parentCaseId, turnId, caseId, verdict: judged.get(caseId) ?? null };
  });
  return { expected: items.length, scored: report.n, targets };
}

/** Errors stay out of agreement. The report is complete when the judge scored every selected case. */
export async function calibrateRecipe(
  fixture: RecipeFixture,
  model: ModelClient,
  settings: Settings,
  split: Split,
): Promise<RecipeReport> {
  const recipe = recipeOf(fixture.id);
  const items = fixture.cases.filter((item) => item.split === split);
  const labeled = items.map((item) => projectedCase(recipe, item));
  const replyModels = new Set<string>();
  const observed: ModelClient = {
    id: model.id,
    async generate(request, signal) {
      const reply = await model.generate(request, signal);
      replyModels.add(reply.model);
      return reply;
    },
  };
  const report = await calibrate(recipeJudge(fixture, observed, settings), labeled, {
    concurrency: 1,
  });
  return {
    id: fixture.id,
    replyModels: [...replyModels].sort(),
    complete: report.n === labeled.length && report.errors.length === 0,
    ...(recipe.project && { coverage: coverageOf(items, report) }),
    ...report,
  };
}
