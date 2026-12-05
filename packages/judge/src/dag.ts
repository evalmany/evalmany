import type {
  DecisionAnswer,
  DecisionClient,
  DecisionQuestion,
  EvalCase,
  JsonValue,
  ModelClient,
  ModelReply,
  ScoreArgs,
  Scorer,
  ScoreValue,
  TrialContext,
} from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { canonicalJson, describeValue, misuseError, sha256Hex } from '@trialkit/core/util';
import { type Conversation, readConversation } from './conversation.js';
import {
  type CheckedGraph,
  checkGraph,
  type DagJudgmentNode,
  type DagNode,
  type DagTaskNode,
  graphText,
  unitOption,
} from './dag-graph.js';
import { askDecisions, confidenceOf, decisionClientOf } from './decision-run.js';
import { checkFunction, checkModel, checkName, choicesText } from './engine.js';
import { dagTaskV1 } from './generation-templates.js';
import { askTextModel } from './model-reply.js';
import { checkWellFormed, temperatureOption } from './options.js';
import { fieldsProblem, parseChoice, parseVerdict, readObject, replyUnreadable } from './reply.js';
import { type GenerationTemplate, type JudgeTemplate, renderTemplate } from './template.js';
import { dagChoiceV1, dagVerdictV1 } from './templates.js';

export type { DagJudgmentNode, DagNode, DagTaskNode, DagVerdictNode } from './dag-graph.js';

/** Options for a decision graph. No model or provider is selected by the package. */
export interface DagJudgeOptions<I = unknown, O = unknown, E = unknown> {
  /** Model client for task nodes and (when `decisions` is unset) judgment nodes. */
  model?: ModelClient | undefined;
  /** Decision client for judgment nodes; task nodes still require `model`. */
  decisions?: DecisionClient | undefined;
  /** Non-empty list of graph nodes forming one single-root acyclic graph. */
  graph: readonly DagNode<I, O, E>[];
  /** Scorer name. Default: `'dag'`. */
  name?: string | undefined;
  /** Picker for case input text. Default: case input (canonical JSON if non-string). */
  input?: ((input: I) => string | undefined) | undefined;
  /** Picker for task output text. Default: task output (canonical JSON if non-string). */
  output?: ((output: O) => string | undefined) | undefined;
  /** Fixed reference text or picker for case `expected`. Default: string `expected`, else `(none)`. */
  expected?: string | ((expected: E) => string | undefined) | undefined;
  /** Model calls only (0–2). Setting any value, including 0, requires `model`. Default: unset. */
  temperature?: number | undefined;
  /** Minimum score (0–1) for fixed verdict nodes to pass. Default: `0.5`. */
  threshold?: number | undefined;
}

/** A 1-based inclusive turn window. Omitted bounds select the conversation's first and last turns. */
export interface DagTurnWindow {
  start?: number | undefined;
  end?: number | undefined;
}

/** A graph on a validated conversation window; delegates still receive the original output. */
export interface ConversationDagJudgeOptions<I = unknown, O = unknown, E = unknown>
  extends Omit<DagJudgeOptions<I, O, E>, 'output'> {
  /** Picker for the conversation object. Default: task output. */
  conversation?: ((output: O) => Conversation | undefined) | undefined;
  /** 1-based inclusive turn window to grade after validating the full conversation. Default: all turns. */
  window?: DagTurnWindow | undefined;
}

/** One visited node. Reasons are concise evidence summaries, not hidden reasoning. */
export interface DagPathEntry {
  id: string;
  kind: 'task' | 'judgment' | 'verdict';
  question: string;
  answer: string | boolean | number;
  reason: string;
  probabilities?: Readonly<Record<string, number>> | undefined;
  confidence?: number | undefined;
}

const OPTIONS = optionNames<DagJudgeOptions>({
  model: true,
  decisions: true,
  graph: true,
  name: true,
  input: true,
  output: true,
  expected: true,
  temperature: true,
  threshold: true,
});
const CONVERSATION_OPTIONS = optionNames<ConversationDagJudgeOptions>({
  model: true,
  decisions: true,
  graph: true,
  name: true,
  input: true,
  expected: true,
  temperature: true,
  threshold: true,
  conversation: true,
  window: true,
});
const TEMPLATES = [dagTaskV1, dagVerdictV1, dagChoiceV1];
const hash = async (value: unknown) => `sha256:${await sha256Hex(canonicalJson(value))}`;

type WindowData = { start: number; end: number; turnIds: string[] };
type Selected = { text: string; window?: WindowData };

function text(option: string, value: unknown, picked: boolean): string {
  if (typeof value === 'string') return value;
  if (picked || value == null)
    throw misuseError(`dagJudge: ${option} must resolve to text, got ${describeValue(value)}`);
  try {
    return canonicalJson(value);
  } catch (cause) {
    throw misuseError(`dagJudge: cannot render ${option}; add an explicit ${option} picker`, {
      cause,
    });
  }
}

function reference<I, O, E>(options: DagJudgeOptions<I, O, E>, evalCase: EvalCase<I, E>): string {
  const expected = options.expected;
  if (typeof expected === 'string') return expected;
  if (expected === undefined)
    return typeof evalCase.expected === 'string' ? evalCase.expected : '(none)';
  return evalCase.expected == null ? '(none)' : text('expected', expected(evalCase.expected), true);
}

function checkModelTemperature(options: Pick<DagJudgeOptions, 'model' | 'temperature'>): void {
  if (options.model === undefined && options.temperature !== undefined)
    throw new TypeError('dagJudge: temperature is only valid with model');
  temperatureOption('dagJudge', options.temperature);
}

function checkOptions<I, O, E>(options: DagJudgeOptions<I, O, E>): CheckedGraph<I, O, E> {
  if (options.decisions !== undefined) decisionClientOf(options.decisions, 'dagJudge: decisions');
  if (options.model !== undefined || options.decisions === undefined)
    checkModel('dagJudge', options.model);
  checkName('dagJudge', options.name);
  if (options.name !== undefined) graphText('name', options.name);
  for (const key of ['input', 'output'] as const) checkFunction('dagJudge', key, options[key]);
  if (options.expected !== undefined && typeof options.expected !== 'string')
    checkFunction('dagJudge', 'expected', options.expected);
  if (typeof options.expected === 'string') checkWellFormed('dagJudge: expected', options.expected);
  checkModelTemperature(options);
  unitOption('threshold', options.threshold === undefined ? 0.5 : options.threshold);
  const graph = checkGraph(options.graph);
  if (options.model === undefined) {
    for (const node of graph.nodes.values()) {
      if (node.kind === 'task') throw new TypeError('dagJudge: model is required for task nodes');
    }
  }
  return graph;
}

/** Executes one selected path, with model tasks and model or decision judgments. */
export function dagJudge<I = unknown, O = unknown, E = unknown>(
  options: DagJudgeOptions<I, O, E>,
): Scorer<I, O, E> {
  rejectUnknownKeys('dagJudge', options, OPTIONS);
  return createDag(options, (output) => ({
    text: text(
      'output',
      options.output === undefined ? output : options.output(output),
      options.output !== undefined,
    ),
  }));
}

function checkWindow(window: DagTurnWindow | undefined): DagTurnWindow {
  if (window === undefined) return Object.freeze({});
  rejectUnknownKeys('conversationDagJudge: window', window, ['start', 'end']);
  for (const key of ['start', 'end'] as const) {
    const value = window[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1))
      throw new RangeError(
        `conversationDagJudge: window.${key} must be a positive safe integer, got ${describeValue(value)}`,
      );
  }
  if ((window.start ?? 1) > (window.end ?? Number.MAX_SAFE_INTEGER))
    throw new RangeError('conversationDagJudge: window.start must not exceed window.end');
  return Object.freeze({ ...window });
}

function selectConversation(value: unknown, window: DagTurnWindow): Selected {
  const read = readConversation(value);
  if ('reason' in read) throw misuseError(`conversationDagJudge: ${read.reason}`);
  const start = window.start ?? 1;
  const end = window.end ?? read.turns.length;
  if (start > read.turns.length || end > read.turns.length)
    throw misuseError(
      `conversationDagJudge: window ${start}..${end} exceeds ${read.turns.length} turns`,
    );
  // The full renderer omits private fields. Select from it to keep original turn numbers.
  const shown = JSON.parse(read.text) as { turns: { id: string }[] };
  const turns = shown.turns.slice(start - 1, end);
  return {
    text: canonicalJson({ turns }),
    window: { start, end, turnIds: turns.map((turn) => turn.id) },
  };
}

/** Runs the graph on a turn window, after validating the complete conversation. */
export function conversationDagJudge<I = unknown, O = unknown, E = unknown>(
  options: ConversationDagJudgeOptions<I, O, E>,
): Scorer<I, O, E> {
  rejectUnknownKeys('conversationDagJudge', options, CONVERSATION_OPTIONS);
  checkFunction('conversationDagJudge', 'conversation', options.conversation);
  const window = checkWindow(options.window);
  return createDag(
    options,
    (output) =>
      selectConversation(
        options.conversation === undefined ? output : options.conversation(output),
        window,
      ),
    window,
  );
}

function checkActive(ctx: Pick<TrialContext, 'signal'>): void {
  ctx.signal.throwIfAborted();
}

async function ask(
  model: ModelClient,
  template: JudgeTemplate | GenerationTemplate,
  prompt: { system: string; user: string },
  temperature: number | undefined,
  ctx: TrialContext,
): Promise<ModelReply> {
  const reply = await askTextModel(
    model,
    {
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      jsonSchema: { name: template.id, schema: template.schema },
      ...(temperature !== undefined && { temperature }),
    },
    ctx,
    'dagJudge',
    { beforePayload: checkActive },
  );
  checkActive(ctx);
  return reply;
}

function checkReplyText(answer: string | boolean, reason: string): void {
  try {
    if (typeof answer === 'string') checkWellFormed('dagJudge reply answer', answer);
    checkWellFormed('dagJudge reply reason', reason);
  } catch (cause) {
    throw replyUnreadable('dagJudge', 'answer and reason must not contain a lone surrogate', cause);
  }
}

function taskReply(reply: ModelReply): { answer: string; reason: string } {
  const data = readObject(reply.text, reply.json, 'dagJudge');
  const problem = fieldsProblem(data, ['reason', 'text']);
  if (problem !== undefined) throw replyUnreadable('dagJudge', problem);
  const { reason, text: answer } = data;
  if (typeof reason !== 'string' || typeof answer !== 'string')
    throw replyUnreadable('dagJudge', 'reason and text must be strings');
  checkReplyText(answer, reason);
  return { answer, reason };
}

async function visitDecision(
  node: DagJudgmentNode,
  client: DecisionClient,
  context: string,
  ctx: TrialContext,
  decisionReplyModels: Map<string, string> | undefined,
) {
  const question: DecisionQuestion =
    node.labels === undefined
      ? { kind: 'yesNo', name: node.id, text: node.question }
      : { kind: 'choice', name: node.id, text: node.question, options: [...node.labels] };
  const { answers, model } = await askDecisions({
    client,
    state: JSON.parse(context) as JsonValue,
    questions: [question],
    signal: ctx.signal,
    addUsage: (usage) => ctx.addUsage(usage),
  });
  checkActive(ctx);
  decisionReplyModels?.set(node.id, model);
  const reply = answers.get(node.id) as Exclude<DecisionAnswer, { kind: 'score' }>;
  let answer: string | boolean;
  let probabilities: Readonly<Record<string, number>>;
  if (reply.kind === 'yesNo') {
    answer = reply.probability >= 0.5;
    probabilities = { yes: reply.probability, no: 1 - reply.probability };
  } else {
    const labels = node.labels as readonly string[];
    let best = -1;
    answer = labels[0] as string;
    for (const label of labels) {
      const p = reply.probabilities[label] as number;
      if (p > best) {
        best = p;
        answer = label;
      }
    }
    probabilities = Object.fromEntries(
      labels.map((option) => [option, reply.probabilities[option] as number]),
    );
  }
  const label = String(answer);
  return {
    entry: {
      id: node.id,
      kind: node.kind,
      question: node.question,
      answer,
      reason: 'Decision answer.',
      probabilities,
      confidence: confidenceOf(reply),
    },
    next: node.edges[label] as string,
    model,
    label,
  };
}

async function visit(
  node: DagTaskNode | DagJudgmentNode,
  options: Pick<DagJudgeOptions, 'model' | 'decisions' | 'temperature'>,
  context: string,
  ctx: TrialContext,
  decisionReplyModels: Map<string, string> | undefined,
) {
  if (node.kind === 'judgment' && options.decisions !== undefined)
    return visitDecision(node, options.decisions, context, ctx, decisionReplyModels);
  let template: JudgeTemplate | GenerationTemplate = dagTaskV1;
  if (node.kind === 'judgment') template = node.labels === undefined ? dagVerdictV1 : dagChoiceV1;
  const labels = node.kind === 'judgment' ? (node.labels ?? []) : [];
  const choices = new Map(labels.map((key) => [key, 0]));
  const prompt = renderTemplate(template, {
    question: node.question,
    evidence: context,
    rubric: node.question,
    context,
    choices: choicesText(choices),
  });
  const reply = await ask(options.model as ModelClient, template, prompt, options.temperature, ctx);
  if (node.kind === 'task') {
    return {
      entry: { id: node.id, kind: node.kind, question: node.question, ...taskReply(reply) },
      next: node.next,
      model: reply.model,
      label: undefined,
    };
  }
  const parsed = node.labels === undefined ? parseVerdict(reply) : parseChoice(reply, choices);
  const answer = 'pass' in parsed ? parsed.pass : parsed.label;
  checkReplyText(answer, parsed.reason);
  const label = String(answer);
  return {
    entry: { id: node.id, kind: node.kind, question: node.question, answer, reason: parsed.reason },
    next: node.edges[label] as string,
    model: reply.model,
    label,
  };
}

function finish<I, O, E>(
  node: Extract<DagNode<I, O, E>, { kind: 'verdict' }>,
  result: ScoreValue,
  path: DagPathEntry[],
  record: { selected: Selected; label: string | undefined; judge: Record<string, unknown> },
): ScoreValue {
  // Invalid delegated results go through core's one result validator unchanged.
  if (typeof result !== 'object' || result === null) return result;
  const { value, pass, reason: delegatedReason, data: delegatedData } = result;
  path.push({
    id: node.id,
    kind: node.kind,
    question: node.id,
    answer: value,
    reason: delegatedReason ?? '',
  });
  const { selected, label, judge } = record;
  const reason =
    node.scorer === undefined
      ? path.map((entry) => `${entry.question}: ${String(entry.answer)}. ${entry.reason}`).join(' ')
      : delegatedReason;
  return {
    value,
    pass,
    ...(reason !== undefined && { reason }),
    data: {
      path,
      ...(label !== undefined && { label }),
      ...(selected.window !== undefined && { window: selected.window }),
      ...(node.scorer !== undefined && {
        delegated: {
          name: node.scorer.name,
          version: node.scorer.version,
          data: delegatedData ?? null,
        },
      }),
      judge,
    },
  };
}

async function addDecisionIdentity(
  judge: Record<string, unknown>,
  decisionReplyModels: Map<string, string>,
): Promise<void> {
  const models = [...decisionReplyModels]
    .sort(([a], [b]) => {
      if (a < b) return -1;
      if (a > b) return 1;
      return 0;
    })
    .map(([node, model]) => ({ node, model }));
  judge['decisionReplyModels'] = models;
  judge['settingsHash'] = await hash({
    settingsHash: judge['settingsHash'],
    decisionReplyModels: models,
  });
}

function evidenceFor<I, O, E>(
  options: DagJudgeOptions<I, O, E>,
  selected: Selected,
  evalCase: EvalCase<I, E>,
  window: DagTurnWindow | undefined,
) {
  let input = selected.text;
  if (window === undefined || options.input !== undefined) {
    input = text(
      'input',
      options.input === undefined ? evalCase.input : options.input(evalCase.input),
      options.input !== undefined,
    );
  }
  return { input, output: selected.text, expected: reference(options, evalCase) };
}

function createDag<I, O, E>(
  options: DagJudgeOptions<I, O, E>,
  select: (output: O) => Selected,
  window?: DagTurnWindow,
): Scorer<I, O, E> {
  const graph = checkOptions(options);
  const { model, decisions, temperature } = options;
  const threshold = options.threshold === undefined ? 0.5 : options.threshold;
  let identity: Promise<Record<string, unknown>> | undefined;
  async function record() {
    const graphHash = await hash(graph.description);
    const templates = Object.freeze(
      await Promise.all(
        TEMPLATES.map(async (template) =>
          Object.freeze({
            template: `${template.id}@${template.version}`,
            hash: await hash(template),
          }),
        ),
      ),
    );
    const settings = {
      graphHash,
      templates,
      temperature: temperature ?? null,
      threshold,
      evidence: window === undefined ? 'canonical-json' : 'conversation-window@2',
      window: window ?? null,
      ...(decisions !== undefined && { decisions: decisions.id }),
    };
    return {
      template: 'dag@2',
      model: model?.id ?? decisions?.id,
      promptSource: 'built-in',
      promptHash: await hash({ graphHash, templates: TEMPLATES }),
      ...settings,
      settingsHash: await hash(settings),
    };
  }
  let readsTextReply = false;
  for (const node of graph.nodes.values()) {
    if (node.kind === 'task' || (node.kind === 'judgment' && !options.decisions)) {
      readsTextReply = true;
      break;
    }
  }
  return {
    name: options.name ?? 'dag',
    version: readsTextReply ? 'dag@2:reply2' : 'dag@2',
    async score(args) {
      const selected = select(args.output);
      const evidence = evidenceFor(options, selected, args.evalCase, window);
      // Only these validated text leaves are lenient; structured defaults and the path stay canonical.
      const contextPrefix = JSON.stringify({
        expected: evidence.expected,
        input: evidence.input,
        output: evidence.output,
      }).slice(0, -1);
      const path: DagPathEntry[] = [];
      let id = graph.root;
      let label: string | undefined;
      let replyModel: string | undefined;
      const decisionReplyModels = decisions === undefined ? undefined : new Map<string, string>();
      for (;;) {
        checkActive(args.ctx);
        const node = graph.nodes.get(id) as DagNode<I, O, E>;
        if (node.kind === 'verdict') {
          const result = await verdict(node, args, threshold);
          checkActive(args.ctx);
          identity ??= record();
          const judge = { ...(await identity), ...(replyModel !== undefined && { replyModel }) };
          if (decisionReplyModels !== undefined)
            await addDecisionIdentity(judge, decisionReplyModels);
          return finish(node, result, path, { selected, label, judge });
        }
        const context = `${contextPrefix},"path":${canonicalJson(path)}}`;
        const step = await visit(
          node,
          { model, decisions, temperature },
          context,
          args.ctx,
          decisionReplyModels,
        );
        path.push(step.entry);
        id = step.next;
        label = step.label ?? label;
        replyModel ??= step.model;
      }
    },
  };
}

async function verdict<I, O, E>(
  node: Extract<DagNode<I, O, E>, { kind: 'verdict' }>,
  args: ScoreArgs<I, O, E>,
  threshold: number,
): Promise<ScoreValue> {
  if (node.scorer !== undefined) return node.scorer.score(args);
  return { value: node.score, pass: node.score >= threshold, reason: `Fixed score ${node.score}.` };
}
