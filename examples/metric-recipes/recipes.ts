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
  validateSpans,
} from '@trialkit/core/util';
import {
  agentPlanAdherenceV1,
  agentPlanQualityV1,
  agentStepEfficiencyV1,
  agentTaskCompletionV1,
  agentToolAppropriatenessV1,
  answerRelevanceV2,
  type CalibrationReport,
  type Conversation,
  type ConversationTurn,
  calibrate,
  citationGroundingV2,
  contextAlignmentV2,
  contextRankingV2,
  contextRelevanceV2,
  contextSufficiencyV2,
  conversationCompletenessV1,
  conversationConsistencyV1,
  conversationGoalAccuracyV1,
  conversationKnowledgeRetentionV1,
  conversationRoleAdherenceAllV1,
  conversationRoleAdherenceV1,
  conversationText,
  conversationTopicAdherenceV1,
  conversationTurnRelevanceV1,
  faithfulnessV2,
  instructionFollowingV2,
  type JudgeTemplate,
  type LabeledOutput,
  metricJudge,
  referenceCoverageV2,
  rubricJudge,
  type Scorer,
  summaryQualityV2,
  trajectoryJudge,
} from '@trialkit/judge';

/** The most UTF-8 bytes of one request, as `canonicalJson` writes it. */
export const MAX_REQUEST_BYTES = 64 * 1024;
const SPLITS = ['development', 'holdout'] as const;
const CASES_PER_SPLIT = 6;

export type Split = (typeof SPLITS)[number];
/** Flat JSON that the person who runs the command supplies; `temperature` also goes to each judge. */
export type Settings = Record<string, unknown> & { temperature?: number | null };

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface RecipeInput {
  question?: string;
  request?: string;
  sourceText?: string;
  history?: { role: string; content: string }[];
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
  template: JudgeTemplate;
  temperature?: number;
}

export interface Recipe {
  /** The id of the fixture file, and the name of the judge. */
  readonly id: string;
  readonly template: JudgeTemplate;
  /** Selects the evidence that the judge sends, and makes the judge. */
  readonly judge: (common: Common, fixture: RecipeFixture) => Judge;
  /** Only a turn recipe has it: one child case for each assistant decision that it grades. */
  readonly project?: (item: RecipeCase) => RecipeCase[];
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

function historyText({ history }: RecipeInput): string {
  const valid = Array.isArray(history) && history.every(isTurn);
  if (!valid) throw misuseError('input.history must be an array of { role, content } turns');
  return history.map((turn, index) => `T${index + 1} (${turn.role}): ${turn.content}`).join('\n');
}

function isTurn(value: unknown): value is { role: string; content: string } {
  if (!isPlainObject(value)) return false;
  const { role, content } = value;
  return typeof role === 'string' && typeof content === 'string';
}

function isTool(value: unknown): value is Tool {
  if (!isPlainObject(value)) return false;
  const { name, description, inputSchema } = value;
  return filled(name) && typeof description === 'string' && isPlainObject(inputSchema);
}

type ProcessField = 'task' | 'tools' | 'planSpanId' | 'successCriteria';

/**
 * The canonical JSON of the stated fields of a process input. A missing or malformed one is misuse,
 * and an input that is not an object has none of them.
 */
function processInput(fields: readonly ProcessField[], input: RecipeInput): string {
  const data: RecipeInput = isPlainObject(input) ? input : {};
  const selected: Record<string, unknown> = {};
  for (const field of fields) selected[field] = processField(field, data[field]);
  return canonicalJson(selected);
}

function processField(field: ProcessField, value: unknown): unknown {
  switch (field) {
    case 'task':
    case 'planSpanId':
      return filledText(value, `input.${field}`);
    case 'tools':
      if (!(Array.isArray(value) && value.every(isTool))) {
        throw misuseError('input.tools must be an array of { name, description, inputSchema }');
      }
      return value.map(({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      }));
    case 'successCriteria':
      if (!(Array.isArray(value) && value.length > 0 && value.every(filled))) {
        throw misuseError('input.successCriteria must be a nonempty array of nonblank strings');
      }
      return value;
  }
}

/** The turns of a conversation with the fields that a judge of a whole conversation grades. */
function selectedTurns(conversation: Conversation) {
  return conversation.turns.map((turn) => {
    const { id, role, content, toolCalls, callId, status } = turn;
    return {
      id,
      role,
      content,
      ...(toolCalls !== undefined && { toolCalls }),
      ...(callId !== undefined && { callId }),
      ...(status !== undefined && { status }),
    };
  });
}

function selectedConversation(conversation: Conversation | undefined): string {
  if (conversation === undefined) throw misuseError('output.conversation is required');
  conversationText(conversation);
  return conversationText({ turns: selectedTurns(conversation) });
}

// --- The judges --------------------------------------------------------------------------------

// A null input has no fields (the type does not admit it, but a dataset can hold it); the judge
// then refuses the missing value as misuse.
const fieldsOf = (input: RecipeInput): RecipeInput => (input as RecipeInput | null) ?? {};
const question = (input: RecipeInput) => fieldsOf(input).question;

/** What a metric judge takes from a recipe. It takes no template: the metric is the template. */
const metricOptions = ({ model, name, rubric, temperature }: Common) => ({
  model,
  name,
  rubric,
  ...(temperature !== undefined && { temperature }),
});

const faithfulness = (common: Common): Judge =>
  metricJudge(faithfulnessV2, {
    ...metricOptions(common),
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      sources: output.retrievedContexts,
      answer: output.answer,
    }),
  });

const answerRelevance = (common: Common): Judge =>
  metricJudge(answerRelevanceV2, {
    ...metricOptions(common),
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      answer: output.answer,
    }),
  });

const sufficiency = (common: Common): Judge =>
  metricJudge(contextSufficiencyV2, {
    ...metricOptions(common),
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      sources: output.retrievedContexts,
    }),
  });

const contextRelevance = (common: Common): Judge =>
  metricJudge(contextRelevanceV2, {
    ...metricOptions(common),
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
      ...metricOptions(common),
      evidence: ({ input, expected }: Case, output: RecipeOutput) => ({
        request: question(input),
        reference: referenceAnswer(expected),
        sources: output.retrievedContexts,
      }),
    });

/** Alignment grades the answer against curated ideal contexts, not against retrieved passages. */
const alignment = (common: Common): Judge =>
  metricJudge(contextAlignmentV2, {
    ...metricOptions(common),
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      sources: fieldsOf(input).idealContexts,
      answer: output.answer,
    }),
  });

const citations = (common: Common): Judge =>
  metricJudge(citationGroundingV2, {
    ...metricOptions(common),
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: question(input),
      sources: output.retrievedContexts,
      answer: output.answer,
    }),
  });

const trajectory =
  (fields: readonly ProcessField[]) =>
  (common: Common): Judge =>
    trajectoryJudge({ ...common, input: (input: RecipeInput) => processInput(fields, input) });

const planQuality = (common: Common): Judge =>
  rubricJudge({
    ...common,
    input: (input: RecipeInput) => processInput(['task', 'tools'], input),
    output: (output: RecipeOutput) => output.plan,
  });

const withHistory = (common: Common): Judge =>
  rubricJudge({
    ...common,
    input: question,
    output: (output: RecipeOutput) => output.answer,
    context: (evalCase) => historyText(evalCase.input),
  });

const wholeConversation = (common: Common): Judge =>
  rubricJudge({
    ...common,
    input: () => '',
    output: (output: RecipeOutput) => selectedConversation(output.conversation),
  });

const summary = (common: Common): Judge =>
  metricJudge(summaryQualityV2, {
    ...metricOptions(common),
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
    ...metricOptions(common),
    evidence: ({ input }: Case, output: RecipeOutput) => ({
      request: fieldsOf(input).request,
      answer: output.answer,
    }),
  });

// --- Turn recipes: one child case for each graded decision -------------------------------------

/** The numbered dialogue before the assistant decision at `end`, with the fields that a judge reads. */
function prefixText(conversation: Conversation, end: number): string {
  const turns = selectedTurns({ turns: conversation.turns.slice(0, end) });
  return canonicalJson({ turns: turns.map((turn, index) => ({ ...turn, number: index + 1 })) });
}

function validateCallSpans(
  call: NonNullable<ConversationTurn['toolCalls']>[number],
  spans: Span[],
): void {
  const expected = canonicalJson(call.arguments);
  let found = false;
  for (const span of spans) {
    const { attributes } = span;
    if (attributes['gen_ai.tool.call.id'] !== call.id) continue;
    found = true;
    if (
      attributes['gen_ai.operation.name'] !== 'execute_tool' ||
      attributes['gen_ai.tool.name'] !== call.name ||
      !Object.hasOwn(attributes, 'gen_ai.tool.call.arguments') ||
      canonicalJson(attributes['gen_ai.tool.call.arguments']) !== expected
    ) {
      throw new TypeError(`tool span ${span.spanId} conflicts with its call ${call.id}`);
    }
  }
  if (!found) throw new TypeError(`tool call ${call.id} needs a mapped span`);
}

function validateCallMappings(
  decision: ConversationTurn,
  results: ConversationTurn[],
  spans: Span[],
): void {
  const calls = decision.toolCalls ?? [];
  for (const call of calls) validateCallSpans(call, spans);
  for (const span of spans) {
    const { attributes } = span;
    if (
      (attributes['gen_ai.operation.name'] === 'execute_tool' ||
        Object.hasOwn(attributes, 'gen_ai.tool.call.id')) &&
      !calls.some((call) => call.id === attributes['gen_ai.tool.call.id'])
    ) {
      throw new TypeError(`tool span ${span.spanId} conflicts with its call mapping`);
    }
  }
  for (const result of results) {
    const mapped = spans.some(
      (span) =>
        result.spanIds?.includes(span.spanId) &&
        span.attributes['gen_ai.tool.call.id'] === result.callId,
    );
    if (!mapped) throw new TypeError(`tool result ${result.id} needs a mapped call span`);
  }
}

/** The spans of the decision at `index` and of the results of its calls, in recorded order. */
function mappedSpans(conversation: Conversation, spans: Span[], index: number): Span[] {
  const decision = conversation.turns[index];
  if (!decision?.spanIds?.length) throw new TypeError('decision needs mapped spans');
  const callIds = new Set((decision.toolCalls ?? []).map((call) => call.id));
  const results = conversation.turns.filter(
    (turn) => turn.role === 'tool' && turn.callId !== undefined && callIds.has(turn.callId),
  );
  if (results.some((turn) => !turn.spanIds?.length)) {
    throw new TypeError('tool results need mapped spans');
  }
  const ids = new Set([...decision.spanIds, ...results.flatMap((turn) => turn.spanIds ?? [])]);
  for (const turn of conversation.turns) {
    if (turn.role === 'assistant' && turn !== decision && turn.spanIds?.some((id) => ids.has(id))) {
      throw new TypeError('decision span mappings must not overlap');
    }
  }
  const selected = spans.filter((span) => ids.has(span.spanId));
  if (selected.length !== ids.size) throw new TypeError('mapped span is missing');
  validateCallMappings(decision, results, selected);
  return selected.map(({ parentSpanId, ...span }) =>
    parentSpanId !== undefined && ids.has(parentSpanId) ? { ...span, parentSpanId } : span,
  );
}

function recordedSpans(item: RecipeCase): Span[] {
  if (!Array.isArray(item.spans) || item.spans.length === 0) {
    throw new TypeError('decision needs recorded spans');
  }
  validateSpans(item.spans);
  return item.spans;
}

/** The assistant decisions that a turn recipe grades: those `marked` and, if named, the target. */
function decisions(item: RecipeCase, marked: (turn: ConversationTurn) => boolean) {
  const conversation = item.output.conversation;
  if (conversation === undefined) throw new TypeError('output.conversation is required');
  conversationText(conversation);
  const target = item.evalCase.input.targetTurnId;
  const targets = conversation.turns
    .map((turn, index) => ({ turn, index }))
    .filter(
      ({ turn }) =>
        turn.role === 'assistant' && marked(turn) && (target === undefined || turn.id === target),
    );
  if (targets.length === 0) throw new TypeError('no matching conversation targets');
  return { conversation, targets };
}

function turnReference(expected: unknown, turnId: string): string {
  let reference: string | undefined;
  if (isPlainObject(expected)) {
    const { turns } = expected;
    if (isPlainObject(turns) && Object.hasOwn(turns, turnId)) {
      reference = referenceAnswer(turns[turnId]);
    }
  }
  if (reference === undefined || trimText(reference) === '') {
    throw new TypeError(`turn ${turnId} needs a non-blank expected.turns referenceAnswer`);
  }
  return reference;
}

/** The decisions with a retrieval snapshot, each as a question, its own passages and, if asked, more. */
function retrievalTurns(options: { answer?: true; reference?: true }) {
  return (item: RecipeCase): RecipeCase[] => {
    const { conversation, targets } = decisions(
      item,
      (turn) => turn.retrievedContexts !== undefined,
    );
    return targets.map(({ turn, index }) => {
      const contexts = turn.retrievedContexts as string[];
      const reference = options.reference
        ? turnReference(item.evalCase.expected, turn.id)
        : undefined;
      return {
        ...item,
        evalCase: {
          id: `${item.evalCase.id}::${turn.id}`,
          input: { question: prefixText(conversation, index) },
          ...(reference !== undefined && { expected: { referenceAnswer: reference } }),
        },
        output: {
          ...(options.answer && { answer: turn.content }),
          retrievedContexts: contexts,
        },
        spans: [],
      };
    });
  };
}

/** Every decision, also one without a call, as a task, its tool menu and its own spans. */
function toolDecisions(item: RecipeCase): RecipeCase[] {
  const { conversation, targets } = decisions(item, () => true);
  return targets.map(({ turn, index }) => {
    if (turn.availableTools === undefined) throw new TypeError('decision needs availableTools');
    return {
      ...item,
      evalCase: {
        id: `${item.evalCase.id}::${turn.id}`,
        input: { task: prefixText(conversation, index), tools: turn.availableTools },
      },
      output: {},
      spans: mappedSpans(conversation, recordedSpans(item), index),
    };
  });
}

// --- Checks of what a judge never reads --------------------------------------------------------

/** `input.conversation` is the exact prefix of the completed `output.conversation`. */
function seedPrefix(item: RecipeCase): void {
  const complete = item.output.conversation;
  selectedConversation(complete);
  const seed = item.evalCase.input.conversation;
  if (
    !(isPlainObject(seed) && Array.isArray(seed.turns)) ||
    Object.keys(seed).some((key) => key !== 'turns')
  ) {
    throw new TypeError('needs a seed conversation');
  }
  const turns = (complete as Conversation).turns;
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

/** A tool decision outside the target must still map its spans, or the transcript is unsound. */
function toolMappings(item: RecipeCase): void {
  turnTarget(item);
  const conversation = item.output.conversation as Conversation;
  const spans = recordedSpans(item);
  for (const [index, turn] of conversation.turns.entries()) {
    if (turn.role === 'assistant' && turn.id !== item.evalCase.input.targetTurnId) {
      mappedSpans(conversation, spans, index);
    }
  }
}

// --- The table ---------------------------------------------------------------------------------

/** An agent recipe grades the recorded spans, and sends only the stated fields of the input. */
const agentRecipe = (
  id: string,
  template: JudgeTemplate,
  fields: readonly ProcessField[],
): Recipe => ({
  id,
  template,
  judge: trajectory(fields),
});

/** A whole-conversation recipe grades every decision of the completed `output.conversation`. */
const conversationRecipe = (id: string, template: JudgeTemplate): Recipe => ({
  id,
  template,
  judge: wholeConversation,
  check: seedPrefix,
});

/** A turn recipe applies a recipe of the same template to each decision, as a child case. */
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
  agentRecipe('agent-task-completion', agentTaskCompletionV1, ['task', 'successCriteria']),
  agentRecipe('agent-tool-appropriateness', agentToolAppropriatenessV1, ['task', 'tools']),
  agentRecipe('agent-step-efficiency', agentStepEfficiencyV1, ['task', 'tools']),
  { id: 'agent-plan-quality', template: agentPlanQualityV1, judge: planQuality },
  agentRecipe('agent-plan-adherence', agentPlanAdherenceV1, ['task', 'tools', 'planSpanId']),
  { id: 'conversation-consistency', template: conversationConsistencyV1, judge: withHistory },
  { id: 'conversation-role-adherence', template: conversationRoleAdherenceV1, judge: withHistory },
  conversationRecipe('conversation-knowledge-retention', conversationKnowledgeRetentionV1),
  conversationRecipe('conversation-role-adherence-all', conversationRoleAdherenceAllV1),
  conversationRecipe('conversation-turn-relevance', conversationTurnRelevanceV1),
  conversationRecipe('conversation-completeness', conversationCompletenessV1),
  conversationRecipe('conversation-goal-accuracy', conversationGoalAccuracyV1),
  conversationRecipe('conversation-topic-adherence', conversationTopicAdherenceV1),
  turnRecipe(
    'conversation-turn-faithfulness',
    faithfulnessV2.template,
    faithfulness,
    retrievalTurns({ answer: true }),
  ),
  turnRecipe(
    'conversation-turn-context-ranking',
    contextRankingV2.template,
    againstReference(contextRankingV2),
    retrievalTurns({ reference: true }),
  ),
  turnRecipe(
    'conversation-turn-reference-coverage',
    referenceCoverageV2.template,
    againstReference(referenceCoverageV2),
    retrievalTurns({ reference: true }),
  ),
  turnRecipe(
    'conversation-turn-context-relevance',
    contextRelevanceV2.template,
    contextRelevance,
    retrievalTurns({}),
  ),
  {
    id: 'conversation-tool-use',
    template: agentToolAppropriatenessV1,
    judge: trajectory(['task', 'tools']),
    project: toolDecisions,
    check: toolMappings,
  },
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
      template: recipe.template,
      ...(temperature !== undefined && temperature !== null && { temperature }),
    },
    fixture,
  );
}

/** The cases that the judge of `recipe` grades for `item`: its children, or the case itself. */
export function projectedCases(recipe: Recipe, item: RecipeCase): RecipeCase[] {
  return recipe.project?.(item) ?? [item];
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
  const labeled = fixture.cases.flatMap((item) => {
    inCase(recipe, item, '', () => {
      checkInput(item);
      checkSpans(item);
      checkLabel(recipe, item);
      recipe.check?.(item);
    });
    return inCase(recipe, item, 'invalid projection: ', () => projectedCases(recipe, item));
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
  const labeled = items.flatMap((item) => projectedCases(recipe, item));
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
