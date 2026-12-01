import {
  type DecisionAnswer,
  type DecisionClient,
  type DecisionQuestion,
  type DecisionReply,
  infrastructureError,
  type JsonValue,
  type TokenUsage,
} from '@trialkit/core';
import { describeValue, isPlainObject } from '@trialkit/core/util';
import { DecisionResponseError } from './decision-error.js';
import { modelCallFailed } from './reply.js';

export function decisionClientOf(value: unknown, option: string): DecisionClient {
  const client = value as DecisionClient | undefined;
  if (
    !client ||
    typeof client.id !== 'string' ||
    client.id === '' ||
    typeof client.decide !== 'function'
  )
    throw new TypeError(`${option} must be a DecisionClient, got ${describeValue(value)}`);
  return client;
}

export function probability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function unreadable(problem: string): never {
  throw infrastructureError(`decision judge reply unreadable: ${problem}`);
}

/** Check a client's usage before the trial can classify it as caller misuse. */
function recordUsage(addUsage: (usage: TokenUsage) => void, raw: unknown): void {
  if (raw === undefined) return;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) unreadable('invalid usage');
  const usage = raw as Record<string, unknown>;
  const fields = [
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'reasoningTokens',
    'cost',
  ] as const;
  if (Object.keys(usage).length && !fields.some((field) => field in usage))
    unreadable('invalid usage');
  const snapshot: TokenUsage = {};
  for (const field of fields) {
    const value = usage[field];
    if (value == null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
      unreadable(`invalid usage ${field}`);
    snapshot[field] = value;
  }
  if (!Number.isFinite((snapshot.inputTokens ?? 0) + (snapshot.outputTokens ?? 0)))
    unreadable('invalid usage token counts');
  addUsage(snapshot);
}

function distributionValues(
  q: Exclude<DecisionQuestion, { kind: 'yesNo' }>,
  probabilities: unknown,
): unknown[] {
  if (q.kind === 'score') {
    if (!Array.isArray(probabilities) || probabilities.length !== q.levels.length)
      unreadable(`answer ${q.name} has wrong levels`);
    return probabilities;
  }
  if (!isPlainObject(probabilities)) unreadable(`answer ${q.name} has wrong options`);
  if (
    Object.keys(probabilities).length !== q.options.length ||
    q.options.some((label) => !Object.hasOwn(probabilities, label))
  )
    unreadable(`answer ${q.name} has wrong options`);
  return q.options.map((label) => probabilities[label]);
}

function validateAnswer(q: DecisionQuestion, answer: Record<string, unknown> | undefined): void {
  if (!answer) unreadable(`answer ${q.name} has a missing or wrong kind`);
  const { kind, probability: yes, confidence, probabilities } = answer;
  if (kind !== q.kind) unreadable(`answer ${q.name} has a missing or wrong kind`);
  if (confidence !== undefined && !probability(confidence))
    unreadable(`answer ${q.name} has an invalid confidence`);
  if (q.kind === 'yesNo') {
    if (!probability(yes)) unreadable(`answer ${q.name} has an invalid probability`);
    return;
  }
  const values = distributionValues(q, probabilities);
  if (!values.every(probability)) unreadable(`answer ${q.name} has an invalid distribution`);
  const total = (values as number[]).reduce((sum, p) => sum + p, 0);
  if (total < 1 - 0.000001 || total > 1 + 0.000001)
    unreadable(`answer ${q.name} has an invalid distribution`);
}

/** The single validation of the provider-neutral reply, before scoring. */
function validateReply(
  reply: DecisionReply,
  questions: readonly DecisionQuestion[],
): ReadonlyMap<string, DecisionAnswer> {
  if (
    !isPlainObject(reply) ||
    typeof reply.model !== 'string' ||
    reply.model === '' ||
    !Array.isArray(reply.answers)
  )
    unreadable('model and answers are required');
  const answers = new Map<string, Record<string, unknown>>();
  for (const raw of reply.answers) {
    if (!isPlainObject(raw)) unreadable('answers must have distinct question names');
    const { name } = raw;
    if (typeof name !== 'string' || answers.has(name))
      unreadable('answers must have distinct question names');
    answers.set(name, raw);
  }
  if (answers.size !== questions.length) unreadable('every question must be answered exactly once');
  for (const q of questions) validateAnswer(q, answers.get(q.name));
  return answers as unknown as ReadonlyMap<string, DecisionAnswer>;
}

export function confidenceOf(answer: DecisionAnswer): number {
  if (answer.kind === 'yesNo') return Math.abs(2 * answer.probability - 1);
  const values =
    answer.kind === 'score' ? answer.probabilities : Object.values(answer.probabilities);
  return answer.confidence ?? Math.abs(2 * Math.max(...values) - 1);
}

/** Send one bounded request, account its usage and validate every answer. */
export async function askDecisions(options: {
  client: DecisionClient;
  state: JsonValue;
  questions: readonly DecisionQuestion[];
  signal?: AbortSignal | undefined;
  addUsage: (usage: TokenUsage) => void;
}): Promise<{ answers: ReadonlyMap<string, DecisionAnswer>; model: string }> {
  const { client, state, questions, signal, addUsage } = options;
  let reply: DecisionReply;
  try {
    reply = await client.decide({ state, questions: structuredClone(questions) }, signal);
  } catch (error) {
    if (error instanceof DecisionResponseError) recordUsage(addUsage, error.usage);
    throw modelCallFailed('judge', error);
  }
  recordUsage(addUsage, reply?.usage);
  return { answers: validateReply(reply, questions), model: reply.model };
}
