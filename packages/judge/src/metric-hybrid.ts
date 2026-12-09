import {
  type DecisionAnswer,
  type DecisionClient,
  type DecisionQuestion,
  infrastructureError,
  type JsonValue,
  type ModelClient,
  type ModelReply,
  type Scorer,
  type TrialContext,
} from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import {
  canonicalJson,
  describeValue,
  errorMessage,
  isPlainObject,
  misuseError,
  sha256Hex,
  trimText,
} from '@trialkit/core/util';
import { askDecisions, confidenceOf, decisionClientOf } from './decision-run.js';
import { decisionState, EVIDENCE_RULE, evidenceMisuse, type prepareEvidence } from './evidence.js';
import { hybridRecipes } from './hybrid-recipes.js';
import { metricDecisionSets } from './metric-decisions.js';
import { askTextModel } from './model-reply.js';
import { isModelClient } from './options.js';
import { fieldsProblem, readObject, replyUnreadable } from './reply.js';
import { splitSentences } from './sentences.js';
import { type GenerationTemplate, type JudgeTemplate, renderTemplate } from './template.js';

/**
 * The clients and rules of a hybrid judge. Faithfulness judges the `sentences` that code splits
 * (the default, with no `extractor`), or the `claims` that its `extractor` returns when `items` is
 * `'claims'`. Answer relevance always has an `extractor` and has no `items`.
 */
export interface HybridOptions {
  /** Extracts the items of the answer: claims for faithfulness, statements for answer relevance. */
  extractor?: ModelClient;
  decisions: DecisionClient;
  /** Answers every question in one request when `decisions` fails. Default: none. */
  fallback?: ModelClient;
  /**
   * Faithfulness only. What the judge scores: `'sentences'` (default; code splits the answer and
   * the judge takes no `extractor`) or `'claims'` (an `extractor` returns the claims; DeepEval's
   * hybrid mode, and it must be asked for).
   */
  items?: 'claims' | 'sentences';
  /**
   * The yes probability at which a check passes, above 0 and at most 1. Default 0.5. Not for
   * claims, which use the fixed band of the recipe.
   */
  threshold?: number;
  /** Claims only. The share of passing claims at which the verdict passes. Default 0.5. */
  scoreThreshold?: number;
  /** Claims only. A claim with the verdict `idk` fails too. Default false. */
  penalizeAmbiguousClaims?: boolean;
}

type Entry = (typeof hybridRecipes)[keyof typeof hybridRecipes];
type Recipe = Entry['recipe'];
const OPTIONS = optionNames<HybridOptions>({
  extractor: true,
  decisions: true,
  fallback: true,
  items: true,
  threshold: true,
  scoreThreshold: true,
  penalizeAmbiguousClaims: true,
});
const EXTRACTION = 'hybrid extraction';
const DECISIONS = 'hybrid decisions';
const FALLBACK = 'hybrid fallback';
const ENCODER = new TextEncoder();
const hash = async (value: unknown) => `sha256:${await sha256Hex(canonicalJson(value))}`;

// Split the one JSON member before decoding it. A second member (even a repeated key)
// cannot parse as its value. Match JSON whitespace only, including at the end.
const MEMBER =
  /^[ \t\r\n]*\{[ \t\r\n]*("(?:[^"\\]|\\[\s\S])*")[ \t\r\n]*:([\s\S]*)\}[ \t\r\n]*(?![\s\S])/;

function boundedUtf8(text: string, max: number): boolean {
  return text.length <= max && ENCODER.encode(text).length <= max;
}

function modelId(value: string): boolean {
  return value.isWellFormed() && trimText(value) !== '';
}

function checkClient(value: unknown, option: string) {
  if (!(isModelClient(value) && modelId(value.id)))
    throw new TypeError(
      `${option} must be a ModelClient with a nonblank Unicode id, got ${describeValue(value)}`,
    );
  return value;
}

function checkRate(value: unknown, option: string): number | undefined {
  if (value !== undefined && !(typeof value === 'number' && value > 0 && value <= 1))
    throw new TypeError(
      `${option} must be a number above 0 and at most 1, got ${describeValue(value)}`,
    );
  return value;
}

/**
 * Whether the judge sentences: `items` is only for a recipe that offers both, and `'sentences'`
 * is the default. Claims must be asked for.
 */
function checkItems(options: Record<string, unknown>, prefix: string, chooses: boolean): boolean {
  const items = options['items'];
  if (items !== undefined && !(chooses && (items === 'claims' || items === 'sentences')))
    throw new TypeError(
      chooses
        ? `${prefix}: hybrid.items must be 'claims' or 'sentences', got ${describeValue(items)}`
        : `${prefix}: hybrid.items is not available: this recipe has one kind of item, got ${describeValue(items)}`,
    );
  return chooses && items !== 'claims';
}

/** The options of the claim rules: only claims have them, and claims have no `threshold`. */
function checkClaimRules(options: Record<string, unknown>, prefix: string, claims: boolean) {
  for (const option of ['scoreThreshold', 'penalizeAmbiguousClaims'] as const)
    if (options[option] !== undefined && !claims)
      throw new TypeError(
        `${prefix}: hybrid.${option} is only for faithfulness with items 'claims', got ${describeValue(options[option])}`,
      );
  if (options['threshold'] !== undefined && claims)
    throw new TypeError(
      `${prefix}: hybrid.threshold is not available: items 'claims' decides by a fixed band, got ${describeValue(options['threshold'])}`,
    );
  const penalize = options['penalizeAmbiguousClaims'];
  if (penalize !== undefined && typeof penalize !== 'boolean')
    throw new TypeError(
      `${prefix}: hybrid.penalizeAmbiguousClaims must be a boolean, got ${describeValue(penalize)}`,
    );
  return {
    scoreThreshold: checkRate(options['scoreThreshold'], `${prefix}: hybrid.scoreThreshold`),
    penalize,
  };
}

function checkHybrid(options: unknown, prefix: string, recipe: Recipe) {
  if (!isPlainObject(options))
    throw new TypeError(`${prefix}: hybrid must be an object, got ${describeValue(options)}`);
  rejectUnknownKeys(`${prefix}: hybrid`, options, OPTIONS);
  const chooses = recipe.patterns.sentence !== null;
  const sentences = checkItems(options, prefix, chooses);
  const extractor = options['extractor'];
  if (sentences && extractor !== undefined)
    throw new TypeError(
      `${prefix}: hybrid.extractor is not available: items 'sentences' splits the answer into sentences, so pass items: 'claims' to extract claims, got ${describeValue(extractor)}`,
    );
  const rules = checkClaimRules(options, prefix, chooses && !sentences);
  const fallback = options['fallback'];
  const decisions = decisionClientOf(options['decisions'], `${prefix}: hybrid.decisions`);
  if (!modelId(decisions.id))
    throw new TypeError(
      `${prefix}: hybrid.decisions.id must be nonblank Unicode, got ${describeValue(decisions.id)}`,
    );
  return {
    sentences,
    extractor: sentences ? undefined : checkClient(extractor, `${prefix}: hybrid.extractor`),
    decisions,
    fallback:
      fallback === undefined ? undefined : checkClient(fallback, `${prefix}: hybrid.fallback`),
    threshold: checkRate(options['threshold'], `${prefix}: hybrid.threshold`),
    ...rules,
  };
}

function textItems(text: string, recipe: Recipe): unknown {
  if (!(boundedUtf8(text, recipe.maxReplyBytes) && text.isWellFormed()))
    throw replyUnreadable(
      EXTRACTION,
      `reply text must be Unicode and at most ${recipe.maxReplyBytes} UTF-8 bytes`,
    );
  const match = MEMBER.exec(text);
  try {
    if (match !== null && JSON.parse(match[1] as string) === 'items')
      return JSON.parse(match[2] as string);
  } catch {
    // Native syntax errors can quote private answer text, including in their cause.
    throw replyUnreadable(EXTRACTION, 'invalid JSON');
  }
  throw replyUnreadable(EXTRACTION, 'expected unfenced JSON with exactly one items field');
}

function structuredItems(json: unknown): unknown {
  if (!isPlainObject(json) || Reflect.ownKeys(json).length !== 1)
    throw new TypeError('expected a structured object with exactly one items field');
  return Object.getOwnPropertyDescriptor(json, 'items')?.value;
}

function itemList(raw: unknown, recipe: Recipe): string[] {
  const count: unknown = Array.isArray(raw)
    ? Object.getOwnPropertyDescriptor(raw, 'length')?.value
    : undefined;
  const min = recipe.allowEmpty ? 0 : 1;
  if (
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < min ||
    count > recipe.maxItems
  )
    throw new TypeError(`items must be an array of ${min} to ${recipe.maxItems} strings`);
  const items: string[] = [];
  for (let i = 0; i < count; i++) {
    const item: unknown = Object.getOwnPropertyDescriptor(raw, String(i))?.value;
    if (
      typeof item !== 'string' ||
      !boundedUtf8(item, recipe.maxItemBytes) ||
      !item.isWellFormed() ||
      trimText(item) === ''
    )
      throw new TypeError(
        `items[${i}] must be a nonblank Unicode string of at most ${recipe.maxItemBytes} UTF-8 bytes`,
      );
    items.push(item);
  }
  return items;
}

function readItems(reply: ModelReply, recipe: Recipe): string[] {
  const rawText = reply.text === '' ? undefined : textItems(reply.text, recipe);
  try {
    if (!modelId(reply.model)) throw new TypeError('reply model must be nonblank Unicode');
    const text = reply.text === '' ? undefined : itemList(rawText, recipe);
    if (reply.json == null) {
      if (text === undefined) throw new TypeError('missing items reply');
      return text;
    }
    const items = itemList(structuredItems(reply.json), recipe);
    if (!boundedUtf8(canonicalJson({ items }), recipe.maxReplyBytes))
      throw new TypeError(`structured reply exceeds ${recipe.maxReplyBytes} UTF-8 bytes`);
    if (
      text !== undefined &&
      (text.length !== items.length || text.some((item, i) => item !== items[i]))
    )
      throw new TypeError('text and structured items must match');
    return items;
  } catch (cause) {
    throw replyUnreadable(EXTRACTION, errorMessage(cause), cause);
  }
}

const VERDICT_PROBABILITY = { yes: 1, no: 0, idk: 0.5 } as const;

/** The name and yes probability of one answer of the fallback, or what is wrong with it. */
function readAnswer(entry: unknown, found: ReadonlyMap<string, number>): [string, number] {
  const row = isPlainObject(entry) ? entry : {};
  const { name, answer } = row;
  const problem =
    fieldsProblem(row, ['name', 'answer']) ??
    (typeof name === 'string' && found.has(name)
      ? 'answers must have distinct names'
      : undefined) ??
    (typeof answer === 'string' && Object.hasOwn(VERDICT_PROBABILITY, answer)
      ? undefined
      : `"answer" must be "yes", "no" or "idk", got ${describeValue(answer)}`);
  if (problem !== undefined || typeof name !== 'string' || typeof answer !== 'string')
    throw replyUnreadable(FALLBACK, problem ?? 'names must be strings');
  return [name, VERDICT_PROBABILITY[answer as keyof typeof VERDICT_PROBABILITY]];
}

/** The yes probability of each question: the one answer for each name, as the fallback gave it. */
function readAnswers(reply: ModelReply, questions: DecisionQuestion[]): Map<string, number> {
  const object = readObject(reply.text, reply.json, FALLBACK);
  const problem = fieldsProblem(object, ['answers']);
  if (problem !== undefined) throw replyUnreadable(FALLBACK, problem);
  const { answers } = object;
  if (!Array.isArray(answers)) throw replyUnreadable(FALLBACK, '"answers" must be an array');
  const found = new Map<string, number>();
  for (const entry of answers as unknown[]) {
    const [name, probability] = readAnswer(entry, found);
    found.set(name, probability);
  }
  if (found.size !== questions.length || questions.some(({ name }) => !found.has(name)))
    throw replyUnreadable(FALLBACK, 'every question must be answered exactly once');
  if (!modelId(reply.model))
    throw replyUnreadable(FALLBACK, 'reply model must be nonblank Unicode');
  return found;
}

async function askTemplate(
  client: ModelClient,
  template: GenerationTemplate,
  vars: Record<string, string>,
  ctx: TrialContext,
  subject: string,
) {
  const { system, user } = renderTemplate(template, vars);
  try {
    return await askTextModel(
      client,
      {
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        jsonSchema: { name: template.id, schema: template.schema },
      },
      ctx,
      subject,
      { usageFirst: true, beforePayload: ({ signal }) => signal.throwIfAborted() },
    );
  } finally {
    ctx.signal.throwIfAborted();
  }
}

function questionsOf(recipe: Recipe, sentences: boolean, count: number): DecisionQuestion[] {
  const { item, sentence, coverage } = recipe.patterns;
  const pattern = (sentences ? sentence : item) as string;
  const questions: DecisionQuestion[] = [];
  for (let n = 1; n <= count; n++)
    questions.push({
      kind: 'yesNo',
      name: `q${n}`,
      text: pattern.replace('{{number}}', String(n)),
    });
  if (coverage !== null) questions.push({ kind: 'yesNo', name: 'coverage', text: coverage });
  return questions;
}

async function decide(
  client: DecisionClient,
  state: JsonValue,
  questions: DecisionQuestion[],
  ctx: TrialContext,
) {
  try {
    const result = await askDecisions({
      client,
      state,
      questions,
      signal: ctx.signal,
      addUsage: (usage) => ctx.addUsage(usage),
    });
    if (!modelId(result.model)) throw new TypeError('reply model must be nonblank Unicode');
    return result;
  } catch (cause) {
    throw infrastructureError(`${DECISIONS}: ${errorMessage(cause)}`, { cause });
  } finally {
    ctx.signal.throwIfAborted();
  }
}

/** One request with every question, because a provider that failed a batch may fail it again. */
async function decideByFallback(
  client: ModelClient,
  template: GenerationTemplate,
  state: JsonValue,
  questions: DecisionQuestion[],
  failure: Error,
  ctx: TrialContext,
) {
  const listed = questions.map(({ name, text }) => ({ name, text }));
  const reply = await askTemplate(
    client,
    template,
    { decision: canonicalJson({ questions: listed, state }) },
    ctx,
    FALLBACK,
  );
  const probabilities = readAnswers(reply, questions);
  const answers = new Map<string, DecisionAnswer>(
    questions.map(({ name }) => [
      name,
      { kind: 'yesNo', name, probability: probabilities.get(name) as number },
    ]),
  );
  const record = { model: reply.model, error: { name: failure.name, message: failure.message } };
  return { answers, record };
}

/** How a judge decides: one yes line for every check, or the verdict band of a claim. */
interface Rule {
  threshold: number;
  claims?: { yesAbove: number; noBelow: number; penalize: boolean; scoreThreshold: number };
}

/** `yes` above the band, `no` below it, and `idk` in it, edges included. */
function verdictOf(p: number, { yesAbove, noBelow }: { yesAbove: number; noBelow: number }) {
  if (p > yesAbove) return 'yes';
  return p < noBelow ? 'no' : 'idk';
}

function grade(
  { threshold, claims }: Rule,
  count: number,
  questions: DecisionQuestion[],
  answers: ReadonlyMap<string, DecisionAnswer>,
) {
  const rows = [];
  const failed: string[] = [];
  let confidence = 1;
  let passedItems = 0;
  for (const { name } of questions) {
    // Every question has one matching yes/no answer, from the decision client or the fallback.
    const answer = answers.get(name) as Extract<DecisionAnswer, { kind: 'yesNo' }>;
    const p = answer.probability;
    const verdict = claims && verdictOf(p, claims);
    const passed = verdict
      ? verdict === 'yes' || (verdict === 'idk' && !claims.penalize)
      : p >= threshold;
    if (!passed) failed.push(name);
    else if (name.startsWith('q')) passedItems++;
    const certainty = confidenceOf(answer);
    confidence = Math.min(confidence, certainty);
    rows.push({
      name,
      probabilities: { yes: p, no: 1 - p },
      confidence: certainty,
      passed,
      ...(verdict && { verdict }),
    });
  }
  const value = count === 0 ? 1 : passedItems / count;
  return {
    value,
    pass: claims === undefined ? failed.length === 0 : value >= claims.scoreThreshold,
    reason: `Hybrid: ${passedItems}/${count} items passed.${failed.length ? ` Failed: ${failed.join(', ')}.` : ''}`,
    data: { questions: rows, confidence },
  };
}

export function metricHybrid(
  template: JudgeTemplate,
  name: string,
  options: unknown,
  select: ReturnType<typeof prepareEvidence>,
): Scorer<unknown, unknown, unknown> {
  const key = `${template.id}@${template.version}`;
  const prefix = `metricJudge: ${key}`;
  if (!Object.hasOwn(hybridRecipes, key))
    throw new TypeError(`${prefix}: no built-in hybrid recipe`);
  const entry: Entry = hybridRecipes[key as keyof typeof hybridRecipes];
  const { recipe } = entry;
  if (canonicalJson(template) !== metricDecisionSets[key]?.templateCanonical)
    throw new TypeError(`${prefix}: hybrid requires the unchanged built-in template`);
  const clients = checkHybrid(options, prefix, recipe);
  const extracting = clients.sentences ? undefined : entry.extractor;
  const rule: Rule = {
    threshold: clients.threshold ?? recipe.threshold,
    ...('bands' in recipe &&
      !clients.sentences && {
        claims: {
          ...recipe.bands,
          penalize: clients.penalize ?? recipe.penalizeAmbiguousClaims,
          scoreThreshold: clients.scoreThreshold ?? recipe.scoreThreshold,
        },
      }),
  };
  const extractorId = clients.extractor?.id;
  const decisionId = clients.decisions.id;
  const fallbackId = clients.fallback?.id;
  let staticIdentity: ReturnType<typeof identity> | undefined;
  async function identity() {
    const templateHash = await hash({
      metric: template,
      ...(extracting && { extractor: extracting }),
    });
    const promptHash = await hash({
      ...(extracting && { system: extracting.system, user: extracting.user }),
      patterns: recipe.patterns,
      ...(fallbackId !== undefined && {
        fallback: { system: entry.fallback.system, user: entry.fallback.user },
      }),
    });
    const settingsHash = await hash({
      mode: 'hybrid',
      evidence: EVIDENCE_RULE,
      templateHash,
      promptHash,
      recipe: {
        ...recipe,
        threshold: rule.threshold,
        ...(rule.claims && {
          scoreThreshold: rule.claims.scoreThreshold,
          penalizeAmbiguousClaims: rule.claims.penalize,
        }),
      },
      ...(recipe.patterns.sentence !== null && {
        items: clients.sentences ? 'sentences' : 'claims',
      }),
      ...(extractorId !== undefined && { extractor: extractorId }),
      decisions: decisionId,
      ...(fallbackId !== undefined && { fallback: fallbackId }),
    });
    return {
      template: recipe.version,
      model: extractorId ?? decisionId,
      decisions: decisionId,
      ...(fallbackId !== undefined && { fallback: fallbackId }),
      promptSource: 'built-in',
      templateHash,
      promptHash,
      settingsHash,
    };
  }
  /** The identity of the configuration, and the models that answered this case. */
  async function record(decisionReplyModel?: string, replyModel?: string) {
    staticIdentity ??= identity();
    return {
      ...(await staticIdentity),
      ...(replyModel !== undefined && { replyModel }),
      ...(decisionReplyModel !== undefined && { decisionReplyModel }),
    };
  }
  async function itemsOf(answer: string, caseId: string, ctx: TrialContext) {
    if (extracting === undefined || clients.extractor === undefined) {
      const sentences = splitSentences(answer);
      if (sentences.length > recipe.maxItems)
        throw misuseError(
          `${prefix}: evidence.answer must have at most ${recipe.maxItems} sentences for case ${caseId}, got ${sentences.length}`,
        );
      return { items: sentences };
    }
    const reply = await askTemplate(
      clients.extractor,
      extracting,
      { answer: canonicalJson({ answer }) },
      ctx,
      EXTRACTION,
    );
    return { items: readItems(reply, recipe), replyModel: reply.model };
  }
  async function decideItems(state: JsonValue, questions: DecisionQuestion[], ctx: TrialContext) {
    try {
      return { ...(await decide(clients.decisions, state, questions, ctx)), record: undefined };
    } catch (failure) {
      if (clients.fallback === undefined || ctx.signal.aborted) throw failure;
      const { answers, record: fallbackRecord } = await decideByFallback(
        clients.fallback,
        entry.fallback,
        state,
        questions,
        failure as Error,
        ctx,
      );
      return { answers, model: undefined, record: fallbackRecord };
    }
  }
  return {
    name,
    version: recipe.version,
    async score({ evalCase, output, spans, ctx }) {
      ctx.signal.throwIfAborted();
      const state = decisionState(select(evalCase, output, spans));
      for (const field of ['request', 'answer'] as const) {
        const text = state[field] as string;
        if (!text.isWellFormed())
          throw evidenceMisuse(
            prefix,
            { place: `evidence.${field}`, rule: 'a string without a lone surrogate', value: text },
            evalCase.id,
          );
      }
      const answer = state['answer'] as string;
      if (trimText(answer) === '') {
        throw evidenceMisuse(
          prefix,
          { place: 'evidence.answer', rule: 'a nonblank string', value: answer },
          evalCase.id,
        );
      }
      const { items, replyModel } = await itemsOf(answer, evalCase.id, ctx);
      state['items'] = items.map((text, i) => ({ id: i + 1, text }));
      const questions = questionsOf(recipe, clients.sentences, items.length);
      // An answer with no claim has nothing to decide.
      const decided =
        questions.length === 0
          ? { answers: new Map<string, DecisionAnswer>(), model: undefined, record: undefined }
          : await decideItems(state as JsonValue, questions, ctx);
      const result = grade(rule, items.length, questions, decided.answers);
      const judge = await record(decided.model ?? decided.record?.model, replyModel);
      ctx.signal.throwIfAborted();
      return {
        ...result,
        data: {
          ...result.data,
          ...(decided.record && { fallback: decided.record }),
          judge,
        },
      };
    },
  };
}
