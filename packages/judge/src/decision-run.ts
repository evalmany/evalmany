import type {
  DecisionAnswer,
  DecisionClient,
  DecisionQuestion,
  DecisionReply,
  JsonValue,
  TokenUsage,
} from '@trialkit/core';
import { describeValue, isPlainObject } from '@trialkit/core/util';
import { DecisionResponseError } from './decision-error.js';
import { recordReplyUsage } from './model-reply.js';
import { modelCallFailed, replyUnreadable } from './reply.js';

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

function unreadable(problem: string, cause?: unknown): never {
  throw replyUnreadable('decision judge', problem, cause);
}

function readScoreDistribution(
  q: Extract<DecisionQuestion, { kind: 'score' }>,
  probabilities: unknown,
): number[] {
  const levelCount = q.levels.length;
  if (!Array.isArray(probabilities) || probabilities.length !== levelCount)
    unreadable(`answer ${q.name} has wrong levels`);
  const snapshot = new Array<number>(levelCount);
  let total = 0;
  for (let index = 0; index < levelCount; index++) {
    let value: unknown;
    try {
      if (Object.hasOwn(probabilities, index)) value = probabilities[index];
    } catch (cause) {
      unreadable(`answer ${q.name} cannot read probabilities[${index}]`, cause);
    }
    if (!probability(value))
      unreadable(
        `answer ${q.name} has an invalid distribution: probabilities[${index}] must be a finite number in [0, 1], got ${describeValue(value)}`,
      );
    snapshot[index] = value;
    total += value;
  }
  checkDistributionTotal(q.name, total);
  return snapshot;
}

function validateChoiceDistribution(
  q: Extract<DecisionQuestion, { kind: 'choice' }>,
  probabilities: unknown,
): void {
  if (
    !isPlainObject(probabilities) ||
    Object.keys(probabilities).length !== q.options.length ||
    q.options.some((label) => !Object.hasOwn(probabilities, label))
  )
    unreadable(`answer ${q.name} has wrong options`);
  let total = 0;
  for (const label of q.options) {
    const value = probabilities[label];
    if (!probability(value)) unreadable(`answer ${q.name} has an invalid distribution`);
    total += value;
  }
  checkDistributionTotal(q.name, total);
}

function checkDistributionTotal(name: string, total: number): void {
  if (total < 1 - 0.000001 || total > 1 + 0.000001)
    unreadable(`answer ${name} has an invalid distribution`);
}

function validateAnswer(
  q: DecisionQuestion,
  answer: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!answer) unreadable(`answer ${q.name} has a missing or wrong kind`);
  const { kind, probability: yes, confidence, probabilities } = answer;
  if (kind !== q.kind) unreadable(`answer ${q.name} has a missing or wrong kind`);
  if (confidence !== undefined && !probability(confidence))
    unreadable(`answer ${q.name} has an invalid confidence`);
  if (q.kind === 'yesNo') {
    if (!probability(yes)) unreadable(`answer ${q.name} has an invalid probability`);
    return answer;
  }
  if (q.kind === 'score')
    return {
      kind,
      name: q.name,
      confidence,
      probabilities: readScoreDistribution(q, probabilities),
    };
  validateChoiceDistribution(q, probabilities);
  return answer;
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
  for (const q of questions) {
    const answer = answers.get(q.name);
    const validated = validateAnswer(q, answer);
    if (validated !== answer) answers.set(q.name, validated);
  }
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
  const { client, state, questions, signal } = options;
  let reply: DecisionReply;
  try {
    reply = await client.decide({ state, questions: structuredClone(questions) }, signal);
  } catch (error) {
    if (error instanceof DecisionResponseError) recordReplyUsage(error, options, 'decision judge');
    throw modelCallFailed('judge', error);
  }
  recordReplyUsage(reply, options, 'decision judge');
  return { answers: validateReply(reply, questions), model: reply.model };
}
