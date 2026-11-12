// A person runs this file with an explicitly supplied model module. No CI entry calls main.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { open, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TextEncoder } from 'node:util';
import type { ModelClient, Scorer, Span } from '@trialkit/core';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
  sha256Hex,
  validateSpans,
} from '@trialkit/core/util';
import {
  agentPlanAdherenceV1,
  agentPlanQualityV1,
  agentStepEfficiencyV1,
  agentTaskCompletionV1,
  agentToolAppropriatenessV1,
  type CalibrationReport,
  type Conversation,
  calibrate,
  citationGroundingV1,
  classifierJudge,
  contextAlignmentV1,
  conversationCompletenessV1,
  conversationConsistencyV1,
  conversationGoalAccuracyV1,
  conversationKnowledgeRetentionV1,
  conversationRoleAdherenceAllV1,
  conversationRoleAdherenceV1,
  conversationText,
  conversationTopicAdherenceV1,
  conversationTurnRelevanceV1,
  instructionFollowingV1,
  type JudgeTemplate,
  type LabeledOutput,
  ragAnswerRelevanceV1,
  ragContextRankingV1,
  ragContextRelevanceV1,
  ragContextSufficiencyV1,
  ragFaithfulnessV1,
  ragReferenceCoverageV1,
  rubricJudge,
  summaryQualityV1,
  trajectoryJudge,
} from '@trialkit/judge';

interface Turn {
  role: string;
  content: string;
}

interface RecipeInput {
  question?: string;
  request?: string;
  sourceText?: string;
  history?: Turn[];
  idealContexts?: string[];
  task?: string | undefined;
  tools?: { name: string; description: string; inputSchema: Record<string, unknown> }[] | undefined;
  planSpanId?: string | undefined;
  conversation?: Conversation;
  targetTurnId?: string;
}

interface RecipeOutput {
  answer?: string;
  sources?: string;
  retrievedContexts?: string[];
  plan?: string;
  summary?: string;
  conversation?: Conversation;
}

export interface RecipeFixture {
  id: string;
  version: string;
  fixtureRevision: string;
  provenance: { author: string; source: string; license: string; labeling: string };
  rubric: string;
  choices?: Record<string, number>;
  cases: (LabeledOutput<RecipeInput, RecipeOutput> & {
    split: 'development' | 'holdout';
    rationale: string;
    spans?: Span[];
  })[];
}

type Settings = Record<string, unknown> & { temperature?: number };
const fixtureDirectory = new URL('../../spec/fixtures/metric-recipes/', import.meta.url);
const MAX_CONTEXT_BYTES = 64 * 1024;

function settingsFrom(value: unknown): Settings {
  if (!isPlainObject(value)) {
    throw new TypeError(`settings must be a JSON object, got ${describeValue(value)}`);
  }
  const entries: [string, unknown][] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (!(typeof key === 'string' && key.isWellFormed())) {
      throw new TypeError(`settings keys must be well-formed strings, got ${describeValue(key)}`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable) {
      throw new TypeError(`settings.${key} must be enumerable, got ${describeValue(descriptor)}`);
    }
    const setting = value[key];
    const valid =
      setting === null ||
      (typeof setting === 'string' && setting.isWellFormed()) ||
      typeof setting === 'boolean' ||
      (typeof setting === 'number' && Number.isFinite(setting));
    if (!valid) {
      throw new TypeError(
        `settings.${key} must be a well-formed string, finite number, boolean or null, got ${describeValue(setting)}`,
      );
    }
    entries.push([key, setting]);
  }
  return Object.fromEntries(entries) as Settings;
}

function historyText(input: RecipeInput): string {
  return (input.history ?? [])
    .map((turn, index) => `T${index + 1} (${turn.role}): ${turn.content}`)
    .join('\n');
}

function numbered(passages: string[] | undefined): string | undefined {
  return passages === undefined
    ? undefined
    : canonicalJson(passages.map((text, index) => ({ id: index + 1, text })));
}

function referenceAnswer(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  const { referenceAnswer: reference } = value;
  return typeof reference === 'string' ? reference : undefined;
}

function processInput(id: string, input: RecipeInput): RecipeInput {
  const selected: RecipeInput = {
    task: input.task,
    tools: input.tools?.map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    })),
  };
  if (id === 'agent-plan-adherence') selected.planSpanId = input.planSpanId;
  return selected;
}

const CONVERSATION_RECIPES = [
  'conversation-knowledge-retention',
  'conversation-role-adherence-all',
  'conversation-turn-relevance',
  'conversation-completeness',
  'conversation-topic-adherence',
  'conversation-goal-accuracy',
];

function selectedConversation(conversation: Conversation | undefined): string {
  if (conversation === undefined) throw misuseError('output.conversation is required');
  conversationText(conversation);
  return conversationText({
    turns: conversation.turns.map((turn) => {
      const { id, role, content, toolCalls, callId, status } = turn;
      return {
        id,
        role,
        content,
        ...(toolCalls !== undefined && { toolCalls }),
        ...(callId !== undefined && { callId }),
        ...(status !== undefined && { status }),
      };
    }),
  });
}

const PROCESS_RECIPES = ['agent-step-efficiency', 'agent-plan-quality', 'agent-plan-adherence'];
const TURN_RETRIEVAL_RECIPES = [
  'conversation-turn-faithfulness',
  'conversation-turn-context-ranking',
  'conversation-turn-reference-coverage',
  'conversation-turn-context-relevance',
];
const TURN_RECIPES = [...TURN_RETRIEVAL_RECIPES, 'conversation-tool-use'];

type RecipeCase = RecipeFixture['cases'][number];

function prefixText(conversation: Conversation, end: number): string {
  return canonicalJson({
    turns: conversation.turns.slice(0, end).map((turn, index) => {
      const { id, role, content, toolCalls, callId, status } = turn;
      return {
        id,
        number: index + 1,
        role,
        content,
        ...(toolCalls !== undefined && { toolCalls }),
        ...(callId !== undefined && { callId }),
        ...(status !== undefined && { status }),
      };
    }),
  });
}

function validateCallSpans(
  call: NonNullable<Conversation['turns'][number]['toolCalls']>[number],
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
  decision: Conversation['turns'][number],
  results: Conversation['turns'],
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
    if (
      !spans.some(
        (span) =>
          result.spanIds?.includes(span.spanId) &&
          span.attributes['gen_ai.tool.call.id'] === result.callId,
      )
    ) {
      throw new TypeError(`tool result ${result.id} needs a mapped call span`);
    }
  }
}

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

function selectedSpans(item: RecipeCase, index: number): Span[] {
  const conversation = item.output.conversation as Conversation;
  if (!conversation.turns[index]?.spanIds?.length) {
    throw new TypeError('decision needs mapped spans');
  }
  if (!Array.isArray(item.spans) || item.spans.length === 0) {
    throw new TypeError('decision needs recorded spans');
  }
  validateSpans(item.spans);
  return mappedSpans(conversation, item.spans, index);
}

function turnReference(id: string, expected: unknown, turnId: string): string | undefined {
  if (id !== 'conversation-turn-context-ranking' && id !== 'conversation-turn-reference-coverage') {
    return undefined;
  }
  let reference: string | undefined;
  if (isPlainObject(expected)) {
    const { turns } = expected;
    if (isPlainObject(turns) && Object.hasOwn(turns, turnId)) {
      reference = referenceAnswer(turns[turnId]);
    }
  }
  if (reference === undefined || reference.trim() === '') {
    throw new TypeError(`turn ${turnId} needs a non-blank expected.turns referenceAnswer`);
  }
  return reference;
}

/** Make independent child cases, one for each selected decision or retrieval snapshot. */
export function projectConversation(id: string, item: RecipeCase): RecipeCase[] {
  const conversation = item.output.conversation;
  if (conversation === undefined) throw new TypeError('output.conversation is required');
  conversationText(conversation);
  const candidates = conversation.turns
    .map((turn, index) => ({ turn, index }))
    .filter(
      ({ turn }) =>
        turn.role === 'assistant' &&
        (id === 'conversation-tool-use' || turn.retrievedContexts !== undefined),
    );
  const target = item.evalCase.input.targetTurnId;
  const selected =
    target === undefined ? candidates : candidates.filter(({ turn }) => turn.id === target);
  if (selected.length === 0) throw new TypeError('no matching conversation targets');
  return selected.map(({ turn, index }) => {
    const question = prefixText(conversation, index);
    if (id === 'conversation-tool-use') {
      if (turn.availableTools === undefined) throw new TypeError('decision needs availableTools');
      return {
        ...item,
        evalCase: {
          id: `${item.evalCase.id}::${turn.id}`,
          input: { task: question, tools: turn.availableTools },
        },
        output: {},
        spans: selectedSpans(item, index),
      };
    }
    const reference = turnReference(id, item.evalCase.expected, turn.id);
    const contexts = turn.retrievedContexts as string[];
    return {
      ...item,
      evalCase: {
        id: `${item.evalCase.id}::${turn.id}`,
        input: { question },
        ...(reference !== undefined && { expected: { referenceAnswer: reference } }),
      },
      output: {
        ...(id === 'conversation-turn-faithfulness' && {
          answer: turn.content,
          sources: numbered(contexts) ?? '[]',
        }),
        retrievedContexts: contexts,
      },
      spans: [],
    };
  });
}
export interface LoadedRecipe {
  fixture: RecipeFixture;
  fixtureHash: string;
}

/** Select only the fields named by each recipe. */
export function recipeJudge(fixture: RecipeFixture, model: ModelClient, settings: Settings = {}) {
  const common = {
    model,
    name: fixture.id,
    rubric: fixture.rubric,
    ...(settings.temperature !== undefined && { temperature: settings.temperature }),
  };
  const answer = {
    ...common,
    input: (input: RecipeInput) => input.question,
    output: (output: RecipeOutput) => output.answer,
  };
  switch (fixture.id) {
    case 'summary-quality':
      return rubricJudge({
        ...common,
        template: summaryQualityV1,
        input: (input: RecipeInput) => input.request,
        context: (evalCase) => evalCase.input.sourceText,
        output: (output: RecipeOutput) => output.summary,
      });
    case 'instruction-following':
      return rubricJudge({
        ...common,
        template: instructionFollowingV1,
        input: (input: RecipeInput) => input.request,
        output: (output: RecipeOutput) => output.answer,
      });
    case 'rag-faithfulness':
    case 'conversation-turn-faithfulness':
      return rubricJudge({
        ...answer,
        template: ragFaithfulnessV1,
        context: (_case, output) => output.sources,
      });
    case 'rag-answer-relevance':
      return rubricJudge({ ...answer, template: ragAnswerRelevanceV1 });
    case 'rag-context-sufficiency':
      return classifierJudge({
        ...common,
        template: ragContextSufficiencyV1,
        input: (input: RecipeInput) => input.question,
        output: (output: RecipeOutput) => output.sources,
        choices: { sufficient: 1, insufficient: 0, conflicting: 0 },
      });
    case 'rag-context-relevance':
    case 'conversation-turn-context-relevance':
      return rubricJudge({
        ...common,
        template: ragContextRelevanceV1,
        input: (input: RecipeInput) => input.question,
        output: (output: RecipeOutput) => numbered(output.retrievedContexts),
      });
    case 'rag-context-ranking':
    case 'rag-reference-coverage':
    case 'conversation-turn-context-ranking':
    case 'conversation-turn-reference-coverage':
      return rubricJudge({
        ...common,
        template: templateOf(fixture.id),
        input: (input: RecipeInput) => input.question,
        output: (output: RecipeOutput) => numbered(output.retrievedContexts),
        expected: referenceAnswer,
      });
    case 'context-alignment':
      return rubricJudge({
        ...answer,
        template: contextAlignmentV1,
        context: (evalCase) => numbered(evalCase.input.idealContexts),
      });
    case 'citation-grounding':
      return rubricJudge({
        ...answer,
        template: citationGroundingV1,
        context: (_case, output) => numbered(output.retrievedContexts),
      });
    case 'agent-task-completion':
      return trajectoryJudge<RecipeInput, RecipeOutput>({
        ...common,
        template: agentTaskCompletionV1,
      });
    case 'agent-tool-appropriateness':
    case 'conversation-tool-use':
      return trajectoryJudge<RecipeInput, RecipeOutput>({
        ...common,
        template: agentToolAppropriatenessV1,
      });
    case 'agent-step-efficiency':
      return trajectoryJudge<RecipeInput, RecipeOutput>({
        ...common,
        template: agentStepEfficiencyV1,
      });
    case 'agent-plan-adherence':
      return trajectoryJudge<RecipeInput, RecipeOutput>({
        ...common,
        template: agentPlanAdherenceV1,
      });
    case 'agent-plan-quality':
      return rubricJudge({
        ...common,
        template: agentPlanQualityV1,
        input: (input: RecipeInput) => canonicalJson(processInput(fixture.id, input)),
        output: (output: RecipeOutput) => output.plan,
      });
    case 'conversation-consistency':
      return rubricJudge({
        ...answer,
        template: conversationConsistencyV1,
        context: (evalCase) => historyText(evalCase.input),
      });
    case 'conversation-role-adherence':
      return rubricJudge({
        ...answer,
        template: conversationRoleAdherenceV1,
        context: (evalCase) => historyText(evalCase.input),
      });
    case 'conversation-knowledge-retention':
    case 'conversation-role-adherence-all':
    case 'conversation-turn-relevance':
    case 'conversation-completeness':
    case 'conversation-topic-adherence':
    case 'conversation-goal-accuracy':
      return rubricJudge({
        ...common,
        template: templateOf(fixture.id),
        input: () => '',
        output: (output: RecipeOutput) => selectedConversation(output.conversation),
      });
    default:
      throw new TypeError(`Unknown recipe id: ${describeValue(fixture.id)}`);
  }
}

export async function readFixtures() {
  const files = (await readdir(fixtureDirectory)).filter((file) => file.endsWith('.json')).sort();
  if (files.length !== 28) throw new Error('Expected all twenty-eight metric recipe fixtures');
  return Promise.all(
    files.map(async (file) => {
      const bytes = await readFile(new URL(file, fixtureDirectory));
      return {
        fixture: JSON.parse(bytes.toString('utf8')) as RecipeFixture,
        fixtureHash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      };
    }),
  );
}

const TEMPLATES: Record<string, JudgeTemplate> = {
  'rag-faithfulness': ragFaithfulnessV1,
  'rag-answer-relevance': ragAnswerRelevanceV1,
  'rag-context-sufficiency': ragContextSufficiencyV1,
  'rag-context-relevance': ragContextRelevanceV1,
  'rag-context-ranking': ragContextRankingV1,
  'rag-reference-coverage': ragReferenceCoverageV1,
  'context-alignment': contextAlignmentV1,
  'citation-grounding': citationGroundingV1,
  'agent-task-completion': agentTaskCompletionV1,
  'agent-tool-appropriateness': agentToolAppropriatenessV1,
  'agent-step-efficiency': agentStepEfficiencyV1,
  'agent-plan-quality': agentPlanQualityV1,
  'agent-plan-adherence': agentPlanAdherenceV1,
  'conversation-consistency': conversationConsistencyV1,
  'conversation-role-adherence': conversationRoleAdherenceV1,
  'conversation-knowledge-retention': conversationKnowledgeRetentionV1,
  'conversation-role-adherence-all': conversationRoleAdherenceAllV1,
  'conversation-turn-relevance': conversationTurnRelevanceV1,
  'conversation-completeness': conversationCompletenessV1,
  'conversation-topic-adherence': conversationTopicAdherenceV1,
  'conversation-goal-accuracy': conversationGoalAccuracyV1,
  'conversation-turn-faithfulness': ragFaithfulnessV1,
  'conversation-turn-context-ranking': ragContextRankingV1,
  'conversation-turn-reference-coverage': ragReferenceCoverageV1,
  'conversation-turn-context-relevance': ragContextRelevanceV1,
  'conversation-tool-use': agentToolAppropriatenessV1,
  'summary-quality': summaryQualityV1,
  'instruction-following': instructionFollowingV1,
};

function templateOf(id: string): JudgeTemplate {
  if (!Object.hasOwn(TEMPLATES, id)) throw new TypeError(`Unknown recipe id: ${describeValue(id)}`);
  return TEMPLATES[id] as JudgeTemplate;
}

export async function snapshotOf(
  fixtures: readonly LoadedRecipe[],
  model: ModelClient,
  settings: Settings,
) {
  canonicalJson(settings); // Programmatic callers also pass JSON settings.
  const recipes = await Promise.all(
    fixtures.map(async ({ fixture, fixtureHash }) => {
      const template = templateOf(fixture.id);
      const choices = Object.keys(fixture.choices ?? {})
        .map((label) => `- ${JSON.stringify(label)}`)
        .join('\n');
      const system = template.system.replace(/\{\{(rubric|choices)\}\}/g, (_match, key: string) =>
        key === 'rubric' ? fixture.rubric : choices,
      );
      return {
        id: fixture.id,
        template: `${template.id}@${template.version}`,
        templateHash: `sha256:${await sha256Hex(canonicalJson(template))}`,
        promptHash: `sha256:${await sha256Hex(system)}`,
        fixtureRevision: fixture.fixtureRevision,
        fixtureHash,
      };
    }),
  );
  return { model: model.id, settings, recipes };
}

interface RecipeCalibration extends CalibrationReport {
  id: string;
  replyModels: string[];
  complete: boolean;
  coverage?: {
    expected: number;
    scored: number;
    targets: { parentCaseId: string; turnId: string; caseId: string; verdict: boolean | null }[];
  };
}

function selectedContexts(id: string, item: RecipeFixture['cases'][number]): string[] | undefined {
  switch (id) {
    case 'rag-context-relevance':
    case 'rag-context-ranking':
    case 'rag-reference-coverage':
    case 'citation-grounding':
      return item.output.retrievedContexts;
    case 'context-alignment':
      return item.evalCase.input.idealContexts;
    default:
      return undefined;
  }
}

function validateProcessInput(id: string, item: RecipeFixture['cases'][number]): void {
  const input = item.evalCase.input;
  if (!isPlainObject(input)) {
    throw new TypeError(`${id}: ${item.evalCase.id} needs a task and tool definitions`);
  }
  const { task, tools, planSpanId } = input;
  const invalidTool = (tool: unknown) => {
    if (!isPlainObject(tool)) return true;
    const { name, description, inputSchema } = tool;
    return (
      typeof name !== 'string' ||
      name.trim() === '' ||
      typeof description !== 'string' ||
      !isPlainObject(inputSchema)
    );
  };
  if (
    typeof task !== 'string' ||
    task.trim() === '' ||
    !Array.isArray(tools) ||
    tools.some(invalidTool)
  ) {
    throw new TypeError(`${id}: ${item.evalCase.id} needs a task and tool definitions`);
  }
  if (
    id === 'agent-plan-adherence' &&
    (typeof planSpanId !== 'string' || planSpanId.trim() === '')
  ) {
    throw new TypeError(`${id}: ${item.evalCase.id} needs a non-blank planSpanId`);
  }
}

function validateProcessCase(
  id: string,
  item: RecipeFixture['cases'][number],
  encoder: TextEncoder,
): void {
  validateProcessInput(id, item);
  const output = item.output;
  if (!isPlainObject(output)) {
    throw new TypeError(`${id}: ${item.evalCase.id} needs an output object`);
  }
  const { plan } = output;
  if (id === 'agent-plan-quality' && typeof plan !== 'string') {
    throw new TypeError(`${id}: ${item.evalCase.id} needs an output with a public plan`);
  }
  const spans = item.spans ?? [];
  if (!Array.isArray(spans) || (id !== 'agent-plan-quality' && spans.length === 0)) {
    throw new TypeError(`${id}: ${item.evalCase.id} needs recorded spans`);
  }
  const evidence = {
    input: processInput(id, item.evalCase.input),
    output: id === 'agent-plan-quality' ? plan : null,
    spans,
  };
  const bytes = encoder.encode(canonicalJson(evidence)).byteLength;
  if (bytes > MAX_CONTEXT_BYTES) {
    throw new RangeError(
      `${id}: ${item.evalCase.id} evidence has ${bytes} UTF-8 bytes (limit ${MAX_CONTEXT_BYTES})`,
    );
  }
  try {
    validateSpans(spans);
  } catch (error) {
    throw new TypeError(
      `${id}: ${item.evalCase.id} invalid recorded spans: ${errorMessage(error)}`,
      {
        cause: error,
      },
    );
  }
}
function validateConversationCase(
  id: string,
  item: RecipeFixture['cases'][number],
  encoder: TextEncoder,
): void {
  const seed = item.evalCase.input.conversation;
  const complete = item.output.conversation;
  let text: string;
  try {
    text = selectedConversation(complete);
  } catch (error) {
    throw new TypeError(`${id}: ${item.evalCase.id} invalid conversation: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  if (
    !(isPlainObject(seed) && Array.isArray(seed.turns)) ||
    Object.keys(seed).some((key) => key !== 'turns')
  ) {
    throw new TypeError(`${id}: ${item.evalCase.id} needs a seed conversation`);
  }
  if (
    complete === undefined ||
    seed.turns.length > complete.turns.length ||
    canonicalJson(seed.turns) !== canonicalJson(complete.turns.slice(0, seed.turns.length))
  ) {
    throw new TypeError(`${id}: ${item.evalCase.id} must preserve the seed conversation prefix`);
  }
  if (TURN_RECIPES.includes(id)) return;
  const bytes = encoder.encode(canonicalJson({ output: JSON.parse(text) as unknown })).byteLength;
  if (bytes > MAX_CONTEXT_BYTES) {
    throw new RangeError(
      `${id}: ${item.evalCase.id} evidence has ${bytes} UTF-8 bytes (limit ${MAX_CONTEXT_BYTES})`,
    );
  }
}

function selectedTurnEvidence(id: string, child: RecipeCase): object {
  const input = child.evalCase.input;
  const expected =
    child.evalCase.expected === undefined ? {} : { expected: child.evalCase.expected };
  if (id === 'conversation-tool-use') return { input, ...expected, spans: child.spans ?? [] };
  const contexts = (child.output.retrievedContexts ?? []).map((text, index) => ({
    id: index + 1,
    text,
  }));
  if (id === 'conversation-turn-faithfulness') {
    return { input, ...expected, output: child.output.answer, context: contexts };
  }
  return { input, ...expected, output: contexts };
}

function validateTurnCase(id: string, item: RecipeCase, encoder: TextEncoder): void {
  validateConversationCase(id, item, encoder);
  if (
    typeof item.evalCase.input.targetTurnId !== 'string' ||
    !item.evalCase.input.targetTurnId.trim()
  ) {
    throw new TypeError(`${id}: ${item.evalCase.id} needs a targetTurnId`);
  }
  if (typeof item.label !== 'boolean') {
    throw new TypeError(`${id}: ${item.evalCase.id} needs a boolean label`);
  }
  let children: RecipeCase[];
  try {
    children = projectConversation(id, item);
    if (id === 'conversation-tool-use') {
      const conversation = item.output.conversation as Conversation;
      for (const [index, turn] of conversation.turns.entries()) {
        if (turn.role === 'assistant' && turn.id !== item.evalCase.input.targetTurnId) {
          mappedSpans(conversation, item.spans as Span[], index);
        }
      }
    }
  } catch (error) {
    throw new TypeError(`${id}: ${item.evalCase.id} invalid projection: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  for (const child of children) {
    const bytes = encoder.encode(canonicalJson(selectedTurnEvidence(id, child))).byteLength;
    if (bytes > MAX_CONTEXT_BYTES) {
      throw new RangeError(
        `${id}: ${child.evalCase.id} evidence has ${bytes} UTF-8 bytes (limit ${MAX_CONTEXT_BYTES})`,
      );
    }
  }
}

function validateTextRecipe(id: string, item: RecipeCase, encoder: TextEncoder): void {
  const input = item.evalCase.input;
  const output = item.output;
  if (!isPlainObject(input)) {
    throw new TypeError(`${id}: ${item.evalCase.id} needs a string request`);
  }
  const { request, sourceText } = input;
  if (typeof request !== 'string') {
    throw new TypeError(`${id}: ${item.evalCase.id} needs a string request`);
  }
  if (!isPlainObject(output)) {
    throw new TypeError(`${id}: ${item.evalCase.id} needs an output object`);
  }
  const { summary, answer } = output;
  let evidence: object;
  if (id === 'summary-quality') {
    if (!request.trim() || typeof sourceText !== 'string' || !sourceText.trim()) {
      throw new TypeError(`${id}: ${item.evalCase.id} needs a non-blank request and sourceText`);
    }
    if (typeof summary !== 'string') {
      throw new TypeError(`${id}: ${item.evalCase.id} needs a string summary`);
    }
    evidence = { input: request, context: sourceText, output: summary };
  } else {
    if (typeof answer !== 'string') {
      throw new TypeError(`${id}: ${item.evalCase.id} needs a string answer`);
    }
    evidence = { input: request, output: answer };
  }
  const bytes = encoder.encode(canonicalJson(evidence)).byteLength;
  if (bytes > MAX_CONTEXT_BYTES) {
    throw new RangeError(
      `${id}: ${item.evalCase.id} evidence has ${bytes} UTF-8 bytes (limit ${MAX_CONTEXT_BYTES})`,
    );
  }
}

function validateFixtureCase(
  id: string,
  item: RecipeFixture['cases'][number],
  encoder: TextEncoder,
): void {
  if (id === 'summary-quality' || id === 'instruction-following') {
    validateTextRecipe(id, item, encoder);
    return;
  }
  if (TURN_RECIPES.includes(id)) {
    validateTurnCase(id, item, encoder);
    return;
  }
  if (CONVERSATION_RECIPES.includes(id)) {
    validateConversationCase(id, item, encoder);
    return;
  }
  if (PROCESS_RECIPES.includes(id)) {
    validateProcessCase(id, item, encoder);
    return;
  }
  if (id === 'rag-context-ranking' || id === 'rag-reference-coverage') {
    const reference = referenceAnswer(item.evalCase.expected);
    if (reference === undefined || reference.trim().length === 0) {
      throw new TypeError(`${id}: ${item.evalCase.id} needs a non-blank expected.referenceAnswer`);
    }
  }
  const text = numbered(selectedContexts(id, item));
  if (text === undefined) return;
  const bytes = encoder.encode(text).byteLength;
  if (bytes > MAX_CONTEXT_BYTES) {
    throw new RangeError(
      `${id}: ${item.evalCase.id} numbered contexts have ${bytes} UTF-8 bytes (limit ${MAX_CONTEXT_BYTES})`,
    );
  }
}

async function validateFixtures(
  fixtures: readonly LoadedRecipe[],
  settings: Settings,
): Promise<void> {
  if (fixtures.length !== 28) throw new Error('Expected all twenty-eight metric recipe fixtures');
  const ids = fixtures.map(({ fixture }) => fixture.id);
  if (new Set(ids).size !== ids.length || ids.some((id) => !Object.hasOwn(TEMPLATES, id))) {
    throw new Error('Expected one fixture for each known metric recipe');
  }
  const encoder = new TextEncoder();
  for (const { fixture } of fixtures) {
    for (const split of ['development', 'holdout']) {
      if (fixture.cases.filter((item) => item.split === split).length !== 6) {
        throw new Error(`${fixture.id}: expected six ${split} cases`);
      }
    }
    if (fixture.cases.length !== 12) throw new Error(`${fixture.id}: expected twelve cases`);
    for (const item of fixture.cases) validateFixtureCase(fixture.id, item, encoder);
    await preflightRequests(fixture, settings);
  }
}

/** Measure the complete request with a local fake before contacting the supplied model. */
export async function preflightRequests(fixture: RecipeFixture, settings: Settings): Promise<void> {
  const encoder = new TextEncoder();
  const fake: ModelClient = {
    id: 'preflight',
    async generate(request) {
      const bytes = encoder.encode(canonicalJson(request)).byteLength;
      if (bytes > MAX_CONTEXT_BYTES) {
        throw new RangeError(
          `projected request has ${bytes} UTF-8 bytes (limit ${MAX_CONTEXT_BYTES})`,
        );
      }
      return {
        text: '',
        model: 'preflight',
        json:
          fixture.id === 'rag-context-sufficiency'
            ? { reason: 'preflight', label: 'sufficient' }
            : { reason: 'preflight', pass: true },
      };
    },
  };
  const cases = fixture.cases.flatMap((item) => projectedCase(fixture.id, item));
  const check = await calibrate(recipeJudge(fixture, fake, settings), cases, { concurrency: 1 });
  if (check.errors.length) throw new Error(`${fixture.id}: ${check.errors[0]?.message}`);
}

function projectedCase(id: string, item: RecipeCase): RecipeCase[] {
  if (TURN_RECIPES.includes(id)) return projectConversation(id, item);
  if (PROCESS_RECIPES.includes(id)) {
    return [
      { ...item, evalCase: { ...item.evalCase, input: processInput(id, item.evalCase.input) } },
    ];
  }
  return [item];
}

function targetCoverage(items: RecipeCase[], report: CalibrationReport) {
  const targets = items.map((item) => {
    const parentCaseId = item.evalCase.id;
    const turnId = item.evalCase.input.targetTurnId as string;
    const caseId = `${parentCaseId}::${turnId}`;
    const disagreement = report.disagreements.find((entry) => entry.caseId === caseId);
    const error = report.errors.some((entry) => entry.caseId === caseId);
    return {
      parentCaseId,
      turnId,
      caseId,
      verdict: error ? null : ((disagreement?.judge ?? item.label) as boolean),
    };
  });
  return { expected: items.length, scored: report.n, targets };
}

/** Errors remain excluded from agreement. A complete report requires every selected case. */
export async function calibrateRecipes(
  fixtures: readonly LoadedRecipe[],
  model: ModelClient,
  settings: Settings,
  split: 'development' | 'holdout',
  reports: RecipeCalibration[] = [],
) {
  await validateFixtures(fixtures, settings);
  const snapshot = await snapshotOf(fixtures, model, settings);
  for (const { fixture } of fixtures) {
    const items = fixture.cases.filter((item) => item.split === split);
    const labeled = items.flatMap((item) => projectedCase(fixture.id, item));
    const replyModels = new Set<string>();
    const observed: ModelClient = {
      id: model.id,
      async generate(request, signal) {
        const reply = await model.generate(request, signal);
        replyModels.add(reply.model);
        return reply;
      },
    };
    const judge: Scorer<RecipeInput, RecipeOutput> = recipeJudge(fixture, observed, settings);
    const report = await calibrate(judge, labeled, { concurrency: 1 });
    reports.push({
      id: fixture.id,
      replyModels: [...replyModels].sort(),
      complete: report.n === labeled.length && report.errors.length === 0,
      ...(TURN_RECIPES.includes(fixture.id) && { coverage: targetCoverage(items, report) }),
      ...report,
    });
  }
  return { ...snapshot, split, complete: reports.every((report) => report.complete), reports };
}

/** Freeze before holdout, including fixture bytes and the full template, not only its id. */
export async function freezeSnapshot(
  snapshot: unknown,
  split: 'development' | 'holdout',
  freezePath: string,
) {
  if (split === 'development' && !existsSync(freezePath)) {
    await writeFile(freezePath, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx' });
  }
  const frozen: unknown = JSON.parse(await readFile(freezePath, 'utf8'));
  if (canonicalJson(frozen) !== canonicalJson(snapshot)) {
    throw new Error(
      'Frozen model, settings, templates, prompts or fixtures changed; do not tune on holdout',
    );
  }
}

async function main() {
  const [modulePath, split, freezePath, reportPath, ...extra] = process.argv.slice(2);
  if (
    !(modulePath && (split === 'development' || split === 'holdout') && freezePath && reportPath) ||
    extra.length > 0
  ) {
    throw new Error(
      'Usage: node examples/metric-recipes/calibrate.ts MODEL_MODULE development|holdout FREEZE_JSON REPORT_JSON',
    );
  }
  // A person selects this module at run time; a static import cannot name their client.
  const supplied = (await import(pathToFileURL(resolve(modulePath)).href)) as {
    model: ModelClient;
    settings: unknown;
  };
  const settings = settingsFrom(supplied.settings);
  if (!supplied.model) {
    throw new TypeError('The supplied module must export model');
  }
  // Windows exclusive create can follow a dangling symlink; refuse that entry first.
  if (lstatSync(reportPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`reportPath must not already exist, got ${describeValue(reportPath)}`);
  }
  const stream = await open(reportPath, 'wx');
  const completed: RecipeCalibration[] = [];
  try {
    let text: string;
    let failure: Error | undefined;
    let snapshot: Record<string, unknown> | undefined;
    try {
      const fixtures = await readFixtures();
      await validateFixtures(fixtures, settings);
      snapshot = await snapshotOf(fixtures, supplied.model, settings);
      await freezeSnapshot(snapshot, split, freezePath);
      const report = await calibrateRecipes(fixtures, supplied.model, settings, split, completed);
      if (!report.complete)
        throw new Error(
          'Calibration is incomplete: require full n and zero errors; inspect the saved report',
        );
      text = JSON.stringify(report, null, 2);
    } catch (error) {
      text = JSON.stringify(
        { ...snapshot, split, error: `Error: ${errorMessage(error)}`, completed },
        null,
        2,
      );
      failure = new Error('Calibration failed; inspect the saved failure record', { cause: error });
    }
    await stream.writeFile(`${text}\n`);
    if (failure) throw failure;
    process.stdout.write(
      `Saved ${reportPath}. Inspect every disagreement. This is smoke calibration, not accuracy validation.\n`,
    );
  } finally {
    await stream.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
