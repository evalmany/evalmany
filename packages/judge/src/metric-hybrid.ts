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
import { replyUnreadable } from './reply.js';
import { splitSentences } from './sentences.js';
import { type GenerationTemplate, type JudgeTemplate, renderTemplate } from './template.js';

/**
 * The clients of a hybrid judge, and the yes probability at which a check passes. Answer relevance
 * has an `extractor`; faithfulness splits the answer into sentences in code and refuses one.
 */
export interface HybridOptions {
  extractor?: ModelClient;
  decisions: DecisionClient;
  /** The yes probability at which each check passes, above 0 and at most 1. Default 0.8. */
  threshold?: number;
}

type Entry = (typeof hybridRecipes)[keyof typeof hybridRecipes];
type Extracting = Extract<Entry, { extractor: unknown }>;
type ExtractingRecipe = Extracting['recipe'];
const OPTIONS = optionNames<HybridOptions>({ extractor: true, decisions: true, threshold: true });
const EXTRACTION = 'hybrid extraction';
const DECISIONS = 'hybrid decisions';
const ENCODER = new TextEncoder();
const hash = async (value: unknown) => `sha256:${await sha256Hex(canonicalJson(value))}`;

// Split the one JSON member before decoding it. A second member (even a repeated key)
// cannot parse as its value. Match JSON whitespace only, including at the end.
const MEMBER =
  /^[ \t\r\n]*\{[ \t\r\n]*("(?:[^"\\]|\\[\s\S])*")[ \t\r\n]*:([\s\S]*)\}[ \t\r\n]*(?![\s\S])/;

// The errors of a failed extraction check. The metric-recipes calibration example reports such a case
// as unassessed; `calibrate` itself lists it in `errors`.
const EXTRACTION_CHECK_ERRORS = new WeakSet<object>();

/** True for the error of a failed hybrid extraction check, and for no other error. */
export function isExtractionCheckError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && EXTRACTION_CHECK_ERRORS.has(error);
}

function boundedUtf8(text: string, max: number): boolean {
  return text.length <= max && ENCODER.encode(text).length <= max;
}

function modelId(value: string): boolean {
  return value.isWellFormed() && trimText(value) !== '';
}

function checkHybrid(options: unknown, prefix: string, extracts: boolean) {
  if (!isPlainObject(options))
    throw new TypeError(`${prefix}: hybrid must be an object, got ${describeValue(options)}`);
  rejectUnknownKeys(`${prefix}: hybrid`, options, OPTIONS);
  const extractor = options['extractor'];
  if (extracts ? !(isModelClient(extractor) && modelId(extractor.id)) : extractor !== undefined)
    throw new TypeError(
      extracts
        ? `${prefix}: hybrid.extractor must be a ModelClient with a nonblank Unicode id, got ${describeValue(extractor)}`
        : `${prefix}: hybrid.extractor is not available: this recipe splits the answer into sentences, got ${describeValue(extractor)}`,
    );
  const decisions = decisionClientOf(options['decisions'], `${prefix}: hybrid.decisions`);
  if (!modelId(decisions.id))
    throw new TypeError(
      `${prefix}: hybrid.decisions.id must be nonblank Unicode, got ${describeValue(decisions.id)}`,
    );
  const threshold = options['threshold'];
  if (
    threshold !== undefined &&
    !(typeof threshold === 'number' && threshold > 0 && threshold <= 1)
  )
    throw new TypeError(
      `${prefix}: hybrid.threshold must be a number above 0 and at most 1, got ${describeValue(threshold)}`,
    );
  return { extractor: extractor as ModelClient | undefined, decisions, threshold };
}

function textItems(text: string, recipe: ExtractingRecipe): unknown {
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

function excerpts(raw: unknown, answer: string, recipe: ExtractingRecipe): string[] {
  const count: unknown = Array.isArray(raw)
    ? Object.getOwnPropertyDescriptor(raw, 'length')?.value
    : undefined;
  if (
    typeof count !== 'number' ||
    !Number.isInteger(count) ||
    count < (recipe.allowEmpty ? 0 : 1) ||
    count > recipe.maxItems
  )
    throw new TypeError(
      `items must be an array of ${recipe.allowEmpty ? 0 : 1} to ${recipe.maxItems} excerpts`,
    );
  const items: string[] = [];
  let end = 0;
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
    const start = answer.indexOf(item, end);
    if (start < 0)
      throw new TypeError(`items[${i}] must occur verbatim after the preceding excerpt`);
    end = start + item.length;
    items.push(item);
  }
  return items;
}

function readItems(reply: ModelReply, answer: string, recipe: ExtractingRecipe): string[] {
  const rawText = reply.text === '' ? undefined : textItems(reply.text, recipe);
  try {
    if (!modelId(reply.model)) throw new TypeError('reply model must be nonblank Unicode');
    const text = reply.text === '' ? undefined : excerpts(rawText, answer, recipe);
    if (reply.json == null) {
      if (text === undefined) throw new TypeError('missing items reply');
      return text;
    }
    const items = excerpts(structuredItems(reply.json), answer, recipe);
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

async function extract(
  client: ModelClient,
  template: GenerationTemplate,
  answer: string,
  ctx: TrialContext,
) {
  const { system, user } = renderTemplate(template, { answer: canonicalJson({ answer }) });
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
      EXTRACTION,
      { usageFirst: true, beforePayload: ({ signal }) => signal.throwIfAborted() },
    );
  } finally {
    ctx.signal.throwIfAborted();
  }
}

function questionsOf(recipe: Entry['recipe'], count: number): DecisionQuestion[] {
  const { item, extraction, coverage } = recipe.patterns;
  const questions: DecisionQuestion[] = [];
  for (let n = 1; n <= count; n++)
    questions.push({ kind: 'yesNo', name: `q${n}`, text: item.replace('{{number}}', String(n)) });
  if (extraction !== null) questions.push({ kind: 'yesNo', name: 'extraction', text: extraction });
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

function grade(
  threshold: number,
  count: number,
  questions: DecisionQuestion[],
  answers: ReadonlyMap<string, DecisionAnswer>,
) {
  const rows = [];
  const failed: string[] = [];
  let confidence = 1;
  let passedItems = 0;
  for (const { name } of questions) {
    // The runner requires one matching yes/no answer per question before returning.
    const answer = answers.get(name) as Extract<DecisionAnswer, { kind: 'yesNo' }>;
    const p = answer.probability;
    const passed = p >= threshold;
    if (!passed && name === 'extraction') {
      const error = replyUnreadable(EXTRACTION, 'items do not cover the full answer');
      EXTRACTION_CHECK_ERRORS.add(error);
      throw error;
    }
    if (!passed) failed.push(name);
    else if (name.startsWith('q')) passedItems++;
    const certainty = confidenceOf(answer);
    confidence = Math.min(confidence, certainty);
    rows.push({ name, probabilities: { yes: p, no: 1 - p }, confidence: certainty, passed });
  }
  return {
    value: count === 0 ? 1 : passedItems / count,
    pass: failed.length === 0,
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
  const extracting = 'extractor' in entry ? entry : undefined;
  if (canonicalJson(template) !== metricDecisionSets[key]?.templateCanonical)
    throw new TypeError(`${prefix}: hybrid requires the unchanged built-in template`);
  const clients = checkHybrid(options, prefix, extracting !== undefined);
  const threshold = clients.threshold ?? recipe.threshold;
  const extractorId = clients.extractor?.id;
  const decisionId = clients.decisions.id;
  let staticIdentity: ReturnType<typeof identity> | undefined;
  async function identity() {
    const templateHash = await hash({
      metric: template,
      ...(extracting && { extractor: extracting.extractor }),
    });
    const promptHash = await hash(
      extracting
        ? {
            system: extracting.extractor.system,
            user: extracting.extractor.user,
            patterns: recipe.patterns,
          }
        : { patterns: recipe.patterns },
    );
    const settingsHash = await hash({
      mode: 'hybrid',
      evidence: EVIDENCE_RULE,
      templateHash,
      promptHash,
      recipe: { ...recipe, threshold },
      ...(extractorId !== undefined && { extractor: extractorId }),
      decisions: decisionId,
    });
    return {
      template: recipe.version,
      model: extractorId ?? decisionId,
      decisions: decisionId,
      promptSource: 'built-in',
      templateHash,
      promptHash,
      settingsHash,
    };
  }
  async function record(decisionReplyModel: string, replyModel?: string) {
    staticIdentity ??= identity();
    const base = await staticIdentity;
    const snapshots = { ...(replyModel !== undefined && { replyModel }), decisionReplyModel };
    return {
      ...base,
      ...snapshots,
      settingsHash: await hash({ settingsHash: base.settingsHash, ...snapshots }),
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
    const reply = await extract(clients.extractor, extracting.extractor, answer, ctx);
    return { items: readItems(reply, answer, extracting.recipe), replyModel: reply.model };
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
      const questions = questionsOf(recipe, items.length);
      const { answers, model } = await decide(
        clients.decisions,
        state as JsonValue,
        questions,
        ctx,
      );
      const result = grade(threshold, items.length, questions, answers);
      const judge = await record(model, replyModel);
      ctx.signal.throwIfAborted();
      return { ...result, data: { ...result.data, judge } };
    },
  };
}
