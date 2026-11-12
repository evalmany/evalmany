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
  conversationKnowledgeRetentionV1,
  conversationRoleAdherenceAllV1,
  conversationRoleAdherenceV1,
  conversationText,
  conversationTopicAdherenceV1,
  conversationTurnRelevanceV1,
  type JudgeTemplate,
  type LabeledOutput,
  ragAnswerRelevanceV1,
  ragContextRankingV1,
  ragContextRelevanceV1,
  ragContextSufficiencyV1,
  ragFaithfulnessV1,
  ragReferenceCoverageV1,
  rubricJudge,
  trajectoryJudge,
} from '@trialkit/judge';

interface Turn {
  role: string;
  content: string;
}

interface RecipeInput {
  question?: string;
  history?: Turn[];
  idealContexts?: string[];
  task?: string | undefined;
  tools?: { name: string; description: string; inputSchema: Record<string, unknown> }[] | undefined;
  planSpanId?: string | undefined;
  conversation?: Conversation;
}

interface RecipeOutput {
  answer?: string;
  sources?: string;
  retrievedContexts?: string[];
  plan?: string;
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
    case 'rag-faithfulness':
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
      return rubricJudge({
        ...common,
        template: ragContextRelevanceV1,
        input: (input: RecipeInput) => input.question,
        output: (output: RecipeOutput) => numbered(output.retrievedContexts),
      });
    case 'rag-context-ranking':
    case 'rag-reference-coverage':
      return rubricJudge({
        ...common,
        template:
          fixture.id === 'rag-context-ranking' ? ragContextRankingV1 : ragReferenceCoverageV1,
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
  if (files.length !== 20) throw new Error('Expected all twenty metric recipe fixtures');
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
  const bytes = encoder.encode(canonicalJson({ output: JSON.parse(text) as unknown })).byteLength;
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

function validateFixtures(fixtures: readonly LoadedRecipe[]): void {
  if (fixtures.length !== 20) throw new Error('Expected all twenty metric recipe fixtures');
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
  }
}

/** Errors remain excluded from agreement. A complete report requires every selected case. */
export async function calibrateRecipes(
  fixtures: readonly LoadedRecipe[],
  model: ModelClient,
  settings: Settings,
  split: 'development' | 'holdout',
  reports: RecipeCalibration[] = [],
) {
  validateFixtures(fixtures);
  const snapshot = await snapshotOf(fixtures, model, settings);
  for (const { fixture } of fixtures) {
    const labeled = fixture.cases
      .filter((item) => item.split === split)
      .map((item) =>
        PROCESS_RECIPES.includes(fixture.id)
          ? {
              ...item,
              evalCase: { ...item.evalCase, input: processInput(fixture.id, item.evalCase.input) },
            }
          : item,
      );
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
      validateFixtures(fixtures);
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
