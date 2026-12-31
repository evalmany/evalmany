import type {
  DecisionAnswer,
  DecisionClient,
  DecisionQuestion,
  DecisionReply,
  JsonValue,
  TokenUsage,
} from '@evalmany/core';
import { isMeteredResponseError, recordReplyUsage } from '@evalmany/core/internal';
import { describeValue, isPlainObject, misuseError } from '@evalmany/core/util';
import { modelCallFailed, replyUnreadable } from './reply.js';

export function decisionClientOf(value: unknown, option: string): DecisionClient {
  const client = value as DecisionClient | undefined;
  if (
    !client ||
    typeof client.id !== 'string' ||
    client.id === '' ||
    typeof client.decide !== 'function'
  )
    throw misuseError(`${option} must be a DecisionClient, got ${describeValue(value)}`);
  return client;
}

export function probability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

class ReplyProblem extends Error {
  readonly #owned = true;

  static is(value: unknown): value is ReplyProblem {
    return typeof value === 'object' && value !== null && #owned in value;
  }
}

function unreadable(problem: string, cause?: unknown): never {
  throw new ReplyProblem(problem, { cause });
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

function readChoiceDistribution(
  q: Extract<DecisionQuestion, { kind: 'choice' }>,
  probabilities: unknown,
): Record<string, number> {
  if (
    !isPlainObject(probabilities) ||
    Object.keys(probabilities).length !== q.options.length ||
    q.options.some((label) => !Object.hasOwn(probabilities, label))
  )
    unreadable(`answer ${q.name} has wrong options`);
  const snapshot: Record<string, number> = {};
  const entry = { value: 0, enumerable: true, configurable: true, writable: true };
  let total = 0;
  for (const label of q.options) {
    const value = probabilities[label];
    if (!probability(value)) unreadable(`answer ${q.name} has an invalid distribution`);
    // Keep even `__proto__` as an ordinary own option key.
    entry.value = value;
    Object.defineProperty(snapshot, label, entry);
    total += value;
  }
  checkDistributionTotal(q.name, total);
  return snapshot;
}

export const DISTRIBUTION_SUM_TOLERANCE = 1e-6;

function checkDistributionTotal(name: string, total: number): void {
  if (total < 1 - DISTRIBUTION_SUM_TOLERANCE || total > 1 + DISTRIBUTION_SUM_TOLERANCE)
    unreadable(`answer ${name} has an invalid distribution`);
}

function checkedAnswer(
  q: DecisionQuestion,
  answer: Record<string, unknown> | undefined,
): DecisionAnswer {
  if (!answer) unreadable(`answer ${q.name} has a missing or wrong kind`);
  const { kind, confidence } = answer;
  const { name } = q;
  if (kind !== q.kind) unreadable(`answer ${name} has a missing or wrong kind`);
  if (confidence !== undefined && !probability(confidence))
    unreadable(`answer ${name} has an invalid confidence`);
  if (q.kind === 'yesNo') {
    const { probability: yes } = answer;
    if (!probability(yes)) unreadable(`answer ${name} has an invalid probability`);
    return { kind: q.kind, name, probability: yes };
  }
  const { probabilities } = answer;
  if (q.kind === 'score')
    return {
      kind: q.kind,
      name,
      probabilities: readScoreDistribution(q, probabilities),
      ...(confidence !== undefined && { confidence }),
    };
  return {
    kind: q.kind,
    name,
    probabilities: readChoiceDistribution(q, probabilities),
    ...(confidence !== undefined && { confidence }),
  };
}

/** The single validation of the provider-neutral reply, before scoring. */
function validateReply(
  reply: DecisionReply,
  questions: readonly DecisionQuestion[],
): { answers: ReadonlyMap<string, DecisionAnswer>; model: string } {
  if (!isPlainObject(reply)) unreadable('model and answers are required');
  const { model } = reply;
  if (typeof model !== 'string' || model === '') unreadable('model and answers are required');
  const { answers: rawAnswers } = reply;
  if (!Array.isArray(rawAnswers)) unreadable('model and answers are required');
  const answers = new Map<string, Record<string, unknown>>();
  for (const raw of rawAnswers) {
    if (!isPlainObject(raw)) unreadable('answers must have distinct question names');
    const { name } = raw;
    if (typeof name !== 'string' || answers.has(name))
      unreadable('answers must have distinct question names');
    answers.set(name, raw);
  }
  if (answers.size !== questions.length) unreadable('every question must be answered exactly once');
  for (const q of questions) answers.set(q.name, checkedAnswer(q, answers.get(q.name)));
  return { answers: answers as unknown as ReadonlyMap<string, DecisionAnswer>, model };
}

export function confidenceOf(answer: DecisionAnswer): number {
  if (answer.kind === 'yesNo') return Math.abs(2 * answer.probability - 1);
  if (answer.confidence !== undefined) return answer.confidence;
  const values =
    answer.kind === 'score' ? answer.probabilities : Object.values(answer.probabilities);
  return Math.abs(2 * values.reduce((top, p) => Math.max(top, p), Number.NEGATIVE_INFINITY) - 1);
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
  const request = { state, questions: structuredClone(questions) };
  let reply: DecisionReply;
  signal?.throwIfAborted();
  try {
    reply = await client.decide(request, signal);
  } catch (error) {
    if (isMeteredResponseError(error)) recordReplyUsage(error, options, 'decision judge');
    throw modelCallFailed('judge', error);
  }
  recordReplyUsage(reply, options, 'decision judge');
  signal?.throwIfAborted();
  try {
    return validateReply(reply, questions);
  } catch (cause) {
    if (ReplyProblem.is(cause)) throw replyUnreadable('decision judge', cause.message, cause.cause);
    throw replyUnreadable('decision judge', 'cannot read model or answers', cause);
  }
}
