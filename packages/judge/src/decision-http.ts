import {
  type DecisionAnswer,
  type DecisionClient,
  type DecisionQuestion,
  type DecisionReply,
  type DecisionRequest,
  infrastructureError,
  type JsonValue,
  type TokenUsage,
} from '@trialkit/core';
import { rejectUnknownKeys } from '@trialkit/core/internal';
import { canonicalJson, describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';
import { DecisionResponseError } from './decision-error.js';
import { tokenCount, tokenUsage } from './model-reply.js';

export interface DecisionHttpOptions {
  apiKey: string;
  model: string;
  baseUrl?: string | undefined;
  fetch?: typeof fetch | undefined;
}

type Provider = 'typesafe' | 'openai';

function invalid(id: string, message: string): never {
  throw infrastructureError(`${id}: ${message}`);
}

async function httpFailure(id: string, response: Response): Promise<never> {
  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    // An unreadable error body does not change the HTTP status.
  }
  const detail = isPlainObject(raw) && isPlainObject(raw['error']) ? raw['error'] : {};
  const { type, message } = detail;
  const label = typeof type === 'string' && type ? type : response.statusText;
  const suffix = typeof message === 'string' && message ? `: ${message}` : '';
  invalid(id, `HTTP ${response.status}${label ? ` ${label}` : ''}${suffix}`);
}

function wireKind(provider: Provider, question: DecisionQuestion): string {
  if (question.kind !== 'yesNo') return question.kind;
  return provider === 'typesafe' ? 'noul' : 'predicate';
}

function wireQuestion(provider: Provider, q: DecisionQuestion): Record<string, unknown> {
  const row: Record<string, unknown> = { type: wireKind(provider, q), instructions: q.text };
  if (provider === 'openai') row['name'] = q.name;
  if (q.kind === 'score') {
    if (provider === 'typesafe') row['criteria'] = q.levels;
    else row['levels'] = q.levels.map((label) => ({ label }));
  }
  if (q.kind === 'choice') {
    if (provider === 'typesafe')
      row['criteria'] = Object.fromEntries(q.options.map((label) => [label, label]));
    else row['choices'] = q.options.map((value) => ({ value }));
  }
  return row;
}

function wireQuestions(provider: Provider, questions: readonly DecisionQuestion[]): unknown {
  if (provider === 'typesafe')
    return Object.fromEntries(questions.map((q) => [q.name, wireQuestion(provider, q)]));
  return questions.map((q) => wireQuestion(provider, q));
}

function arrayProbabilities(id: string, raw: unknown, q: DecisionQuestion): unknown {
  if (!Array.isArray(raw) || q.kind === 'yesNo') invalid(id, 'invalid answer probabilities');
  const entries = new Map<unknown, unknown>();
  for (const entry of raw) {
    if (!isPlainObject(entry)) invalid(id, 'invalid probability value');
    const { value, label, probability } = entry;
    if (entries.has(value)) invalid(id, 'invalid or duplicate probability value');
    if (
      q.kind === 'score' &&
      label !== undefined &&
      (typeof value !== 'number' || label !== q.levels[value])
    ) {
      invalid(id, 'answer level label does not match the question');
    }
    entries.set(value, probability);
  }
  const expected = q.kind === 'score' ? q.levels.map((_, i) => i) : q.options;
  if (entries.size !== expected.length || expected.some((key) => !entries.has(key)))
    invalid(id, 'answer probability values do not match the question');
  return q.kind === 'score'
    ? expected.map((key) => entries.get(key))
    : Object.fromEntries(expected.map((key) => [key, entries.get(key)]));
}

function typesafeProbabilities(id: string, raw: unknown, q: DecisionQuestion): unknown {
  if (!isPlainObject(raw) || q.kind === 'yesNo') invalid(id, 'invalid answer probabilities');
  const expected = q.kind === 'score' ? q.levels.map((_, index) => String(index)) : q.options;
  if (
    Object.keys(raw).length !== expected.length ||
    expected.some((key) => !Object.hasOwn(raw, key))
  )
    invalid(id, 'answer probability values do not match the question');
  return q.kind === 'score'
    ? expected.map((key) => raw[key])
    : Object.fromEntries(expected.map((key) => [key, raw[key]]));
}

function answerEntries(
  provider: Provider,
  id: string,
  raw: unknown,
): { name: unknown; answer: unknown }[] {
  if (provider === 'typesafe') {
    if (!isPlainObject(raw)) invalid(id, 'invalid decision answers');
    return Object.entries(raw).map(([name, answer]) => ({ name, answer }));
  }
  if (!Array.isArray(raw)) invalid(id, 'invalid decision answers');
  return raw.map((answer: unknown) => ({
    name: isPlainObject(answer) ? answer['name'] : undefined,
    answer,
  }));
}

function checkLegend(id: string, name: string, q: DecisionQuestion, legend: unknown): void {
  if (q.kind !== 'score' || legend === undefined) return;
  if (
    !isPlainObject(legend) ||
    Object.keys(legend).length !== q.levels.length ||
    q.levels.some((label, index) => legend[String(index)] !== label)
  )
    invalid(id, `answer level labels do not match: ${name}`);
}

function parseAnswer(
  provider: Provider,
  id: string,
  request: DecisionRequest,
  name: unknown,
  answer: unknown,
): DecisionAnswer {
  if (typeof name !== 'string' || !isPlainObject(answer)) invalid(id, 'invalid decision answer');
  const { type, legend, noul, probability: yes, probabilities: distribution, confidence } = answer;
  if (type === 'refusal') invalid(id, `decision refused: ${name}`);
  const question = request.questions.find((q) => q.name === name);
  if (!question) invalid(id, `unknown decision answer: ${name}`);
  if (provider === 'typesafe') checkLegend(id, name, question, legend);
  if (type !== wireKind(provider, question)) invalid(id, `wrong answer type: ${name}`);
  if (question.kind === 'yesNo')
    return {
      kind: 'yesNo',
      name,
      probability: (provider === 'typesafe' ? noul : yes) as number,
      ...(Object.hasOwn(answer, 'confidence') && { confidence }),
    } as DecisionAnswer;
  const probabilities =
    provider === 'typesafe'
      ? typesafeProbabilities(id, distribution, question)
      : arrayProbabilities(id, distribution, question);
  return {
    kind: question.kind,
    name,
    probabilities,
    ...(Object.hasOwn(answer, 'confidence') && { confidence }),
  } as DecisionAnswer;
}

/** A reported invalid count is an error, not an omitted usage field. */
function providerUsage(id: string, value: unknown): TokenUsage | undefined {
  if (value == null) return undefined;
  if (!isPlainObject(value)) invalid(id, 'invalid usage');
  const inputDetails = value['input_tokens_details'];
  const outputDetails = value['output_tokens_details'];
  if (inputDetails != null && !isPlainObject(inputDetails))
    invalid(id, 'invalid usage input_tokens_details');
  if (outputDetails != null && !isPlainObject(outputDetails))
    invalid(id, 'invalid usage output_tokens_details');
  const input: Record<string, unknown> = inputDetails ?? {};
  const output: Record<string, unknown> = outputDetails ?? {};
  const counts = {
    input_tokens: value['input_tokens'],
    output_tokens: value['output_tokens'],
    total_tokens: value['total_tokens'],
    cached_tokens: input['cached_tokens'],
    cache_write_tokens: input['cache_write_tokens'],
    reasoning_tokens: output['reasoning_tokens'],
  };
  for (const [name, count] of Object.entries(counts)) {
    if (count != null && tokenCount(count) === undefined) invalid(id, `invalid usage ${name}`);
  }
  return tokenUsage({
    inputTokens: counts.input_tokens,
    outputTokens: counts.output_tokens,
    cachedInputTokens: counts.cached_tokens,
    reasoningTokens: counts.reasoning_tokens,
  });
}

function parseReply(
  provider: Provider,
  id: string,
  request: DecisionRequest,
  raw: unknown,
): DecisionReply {
  const usage = providerUsage(id, isPlainObject(raw) ? raw['usage'] : undefined);
  try {
    if (!isPlainObject(raw)) invalid(id, 'invalid decision reply');
    const { model, answers: sourceAnswers } = raw;
    if (typeof model !== 'string' || model === '') invalid(id, 'invalid decision reply');
    const source = answerEntries(provider, id, sourceAnswers);
    const answers = source.map(({ name, answer }) =>
      parseAnswer(provider, id, request, name, answer),
    );
    return { model, answers, ...(usage && { usage }) };
  } catch (error) {
    throw new DecisionResponseError(error, usage);
  }
}

function openaiPart(state: JsonValue): Record<string, unknown> {
  if (typeof state === 'string') return { type: 'input_text', text: state };
  if (isPlainObject(state) || (Array.isArray(state) && state.every(isPlainObject)))
    return { type: 'input_json', data: state };
  return { type: 'input_text', text: canonicalJson(state) };
}

export function decisionHttp(provider: Provider, options: DecisionHttpOptions): DecisionClient {
  const who = provider === 'typesafe' ? 'typesafeDecisions' : 'openaiDecisions';
  rejectUnknownKeys(who, options, ['apiKey', 'model', 'baseUrl', 'fetch']);
  const { apiKey, model } = options;
  if (typeof apiKey !== 'string' || apiKey === '')
    throw new TypeError(`${who}: apiKey must be a non-empty string`);
  if (typeof model !== 'string' || model === '')
    throw new TypeError(`${who}: model must be a non-empty string, got ${describeValue(model)}`);
  const baseUrl =
    options.baseUrl ??
    (provider === 'typesafe' ? 'https://api.typesafe.ai' : 'https://api.openai.com');
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError(`${who}: baseUrl must be an HTTP URL, got ${describeValue(baseUrl)}`);
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new TypeError(`${who}: baseUrl must be an HTTP URL, got ${describeValue(baseUrl)}`);
  const send = options.fetch ?? globalThis.fetch;
  if (typeof send !== 'function')
    throw new TypeError(`${who}: fetch must be a function, got ${describeValue(send)}`);
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/v1/${provider === 'typesafe' ? 'systemone' : 'decisions'}`;
  const id = `${provider}:${model}`;
  return {
    id,
    async decide(request, signal) {
      const body =
        provider === 'typesafe'
          ? { model, state: request.state, questions: wireQuestions(provider, request.questions) }
          : {
              model,
              input: [{ role: 'user', content: [openaiPart(request.state)] }],
              questions: wireQuestions(provider, request.questions),
            };
      let response: Response;
      try {
        response = await send(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
          ...(signal && { signal }),
          redirect: 'error',
        });
      } catch (error) {
        throw infrastructureError(`${id}: ${errorMessage(error)}`, { cause: error });
      }
      if (!response.ok) await httpFailure(id, response);
      let raw: unknown;
      try {
        raw = await response.json();
      } catch {
        invalid(id, 'the reply is not JSON');
      }
      return parseReply(provider, id, request, raw);
    },
  };
}
