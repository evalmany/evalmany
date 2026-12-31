import type { Scorer, TokenUsage } from '@evalmany/core';
import {
  isMeteredResponseError,
  MeteredResponseError,
  readEmbeddingVectors,
  readPortUsage,
  recordReplyUsage,
  rejectUnknownKeys,
} from '@evalmany/core/internal';
import { describeValue, isPlainObject, misuseError, trimText } from '@evalmany/core/util';
import { decisionPost } from './decision-transport.js';
import { tokenUsage } from './model-reply.js';
import { checkOpenaiKey, describeRedacted } from './openai-connection.js';
import { modelCallFailed, replyUnreadable } from './reply.js';

export type { Scorer } from '@evalmany/core';
export { MeteredResponseError } from '@evalmany/core/internal';

export interface EmbeddingReply {
  readonly vectors: readonly (readonly number[])[];
  readonly usage?: TokenUsage | null | undefined;
}

/** An app-owned client that returns one vector per input, in input order. */
export interface EmbeddingClient {
  readonly id: string;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<EmbeddingReply>;
}

/** Options of `openaiEmbedding`. */
export interface OpenAIEmbeddingOptions {
  /** Base URL with the API version path (`https://api.openai.com/v1`). `/embeddings` is appended. */
  baseURL: string;
  /** The embedding model name that the server expects. */
  model: string;
  /** A nonempty, visible ASCII string. Option errors do not show it. */
  apiKey: string;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch | undefined;
  /** Limit for one request, including the reply body, in ms. Default: 120000. */
  requestTimeoutMs?: number | undefined;
}

/** Options of `embeddingSimilarity`. */
export interface EmbeddingSimilarityOptions<O = unknown, E = unknown> {
  model: EmbeddingClient;
  /** The similarity needed to pass, from 0 to 1. Required. */
  threshold: number;
  /** Scorer name. Default: `embeddingSimilarity`. */
  name?: string | undefined;
  /** Picks the text to embed. Default: the task output. */
  output?: ((output: O) => string | undefined) | undefined;
  /** Picks the reference text. Default: the `expected` of the case. */
  expected?: ((expected: E) => string | undefined) | undefined;
}

const WHO = 'embeddingSimilarity';
const MAX_TEXTS = 256;
const MAX_UNITS = 65_536;
const MAX_REPLY_BYTES = 8 * 1024 * 1024;

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && trimText(value) !== '';
}

function checkTexts(texts: readonly string[], subject: string): void {
  if (!Array.isArray(texts) || texts.length === 0 || texts.length > MAX_TEXTS) {
    throw misuseError(`${subject}: texts must be an array of 1 to ${MAX_TEXTS} strings`);
  }
  let units = 0;
  for (const text of texts) {
    if (typeof text !== 'string' || text.length === 0)
      throw misuseError(`${subject}: texts must contain only nonempty strings`);
    units += text.length;
    if (units > MAX_UNITS) throw misuseError(`${subject}: texts exceed 65,536 UTF-16 units`);
  }
}

function snapshotReplyVectors(reply: EmbeddingReply, id: string): number[][] {
  let vectors: number[][] | string;
  try {
    vectors = readEmbeddingVectors(reply?.vectors, 2, true);
  } catch (cause) {
    throw replyUnreadable(id, 'cannot read vectors', cause);
  }
  if (typeof vectors === 'string') throw replyUnreadable(id, vectors);
  return vectors;
}

function wireVectors(data: unknown, count: number, id: string): number[][] {
  if (!Array.isArray(data) || data.length !== count)
    throw replyUnreadable(id, `expected vector count ${count}`);
  const vectors: unknown[] = new Array(count);
  for (const item of data as unknown[]) {
    const row = isPlainObject(item) ? item : undefined;
    const index = row?.['index'];
    if (
      typeof index !== 'number' ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= count ||
      Object.hasOwn(vectors, index)
    ) {
      throw replyUnreadable(id, 'each vector must have a distinct input index');
    }
    vectors[index] = row?.['embedding'];
  }
  const ordered = readEmbeddingVectors(vectors, count);
  if (typeof ordered === 'string') throw replyUnreadable(id, ordered);
  return ordered;
}

function wireReply(raw: unknown, count: number, id: string): EmbeddingReply {
  const envelope = isPlainObject(raw) ? raw : undefined;
  const usage = envelope?.['usage'];
  const details = isPlainObject(usage) ? usage['prompt_tokens_details'] : undefined;
  const tokens = isPlainObject(usage)
    ? tokenUsage({
        inputTokens: usage['prompt_tokens'],
        cachedInputTokens: isPlainObject(details) ? details['cached_tokens'] : undefined,
        cost: usage['cost'],
      })
    : undefined;
  try {
    const vectors = wireVectors(envelope?.['data'], count, id);
    return { vectors, ...(tokens && { usage: tokens }) };
  } catch (cause) {
    if (tokens === undefined) throw cause;
    throw new MeteredResponseError(cause, tokens);
  }
}

function embeddingEndpoint(who: string, baseURL: string): string {
  const url =
    typeof baseURL === 'string' && /^https?:\/\/[^/]/iu.test(baseURL) ? URL.parse(baseURL) : null;
  const credentials = typeof baseURL === 'string' && /^[^:]+:\/\/[^/?#]*@/u.test(baseURL);
  if (!url || credentials || /[^!-~]|[?#\\]/u.test(baseURL))
    throw new TypeError(
      `${who}: baseURL must be an ASCII HTTP(S) URL without credentials, query or fragment, got ${describeRedacted(baseURL, 'a redacted URL')}`,
    );
  return `${baseURL.replace(/\/+$/u, '')}/embeddings`;
}

/** Creates a client for an OpenAI-compatible embeddings endpoint. */
export function openaiEmbedding(options: OpenAIEmbeddingOptions): EmbeddingClient {
  const who = 'openaiEmbedding';
  rejectUnknownKeys(who, options, ['apiKey', 'baseURL', 'fetch', 'model', 'requestTimeoutMs']);
  const {
    apiKey,
    baseURL,
    model,
    fetch: send = globalThis.fetch,
    requestTimeoutMs = 120_000,
  } = options;
  const endpoint = embeddingEndpoint(who, baseURL);
  if (!nonblank(model))
    throw new TypeError(`${who}: model must be a nonblank string, got ${describeValue(model)}`);
  checkOpenaiKey(who, apiKey);
  if (typeof send !== 'function')
    throw new TypeError(`${who}: fetch must be a function, got ${describeValue(send)}`);
  if (
    !Number.isFinite(requestTimeoutMs) ||
    requestTimeoutMs <= 0 ||
    requestTimeoutMs > 2_147_483_647
  )
    throw new RangeError(
      `${who}: requestTimeoutMs must be above 0 and at most 2147483647, got ${describeValue(requestTimeoutMs)}`,
    );
  const id = `openai:${model}`;
  return {
    id,
    async embed(texts, signal) {
      signal?.throwIfAborted();
      checkTexts(texts, who);
      const count = texts.length;
      const raw = await decisionPost({
        id,
        url: endpoint,
        baseURL,
        apiKey,
        send,
        timeoutMs: requestTimeoutMs,
        signal,
        body: { model, input: texts, encoding_format: 'float' },
        maxReplyBytes: MAX_REPLY_BYTES,
      });
      signal?.throwIfAborted();
      return wireReply(raw, count, id);
    },
  };
}

function scale(vector: readonly number[]): number {
  let max = 0;
  for (const value of vector) max = Math.max(max, Math.abs(value));
  return max;
}

function cosine(left: readonly number[], right: readonly number[], id: string): number {
  const leftScale = scale(left);
  const rightScale = scale(right);
  if (leftScale === 0 || rightScale === 0) throw replyUnreadable(id, 'cannot score a zero vector');
  let dot = 0;
  let ll = 0;
  let rr = 0;
  for (let i = 0; i < left.length; i++) {
    const a = (left[i] as number) / leftScale;
    const b = (right[i] as number) / rightScale;
    dot += a * b;
    ll += a * a;
    rr += b * b;
  }
  return Math.min(1, Math.max(0, dot / Math.sqrt(ll * rr)));
}

function checkPicker(field: string, value: unknown): void {
  if (
    value !== undefined &&
    (typeof value !== 'function' ||
      Object.prototype.toString.call(value) === '[object AsyncFunction]')
  ) {
    throw new TypeError(
      `${WHO}: ${field} must be a synchronous picker, got ${describeValue(value)}`,
    );
  }
}

function scoringText(value: unknown, field: string, name: string, caseId: string): string {
  if (typeof value !== 'string' || value === '')
    throw misuseError(`${name}: ${field} must be a nonempty string for case ${caseId}`);
  return value;
}

/** Compares selected texts by cosine similarity, clipped to [0, 1]. */
export function embeddingSimilarity<O = unknown, E = unknown>(
  options: EmbeddingSimilarityOptions<O, E>,
): Scorer<unknown, O, E> {
  rejectUnknownKeys(WHO, options, ['model', 'threshold', 'name', 'output', 'expected']);
  const { model, threshold, name = WHO, output, expected } = options;
  if (!nonblank(model?.id) || typeof model.embed !== 'function')
    throw misuseError(
      `${WHO}: model must have a nonblank id and embed function, got ${describeValue(model)}`,
    );
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw new RangeError(
      `${WHO}: threshold must be a number from 0 to 1, got ${describeValue(threshold)}`,
    );
  if (!nonblank(name))
    throw new TypeError(`${WHO}: name must be a nonblank string, got ${describeValue(name)}`);
  checkPicker('output', output);
  checkPicker('expected', expected);
  const subject = `${name} (${model.id})`;
  return {
    name,
    version: '1',
    async score({ evalCase, output: raw, ctx }) {
      ctx.signal.throwIfAborted();
      const { expected: reference, id } = evalCase;
      if (reference == null) throw misuseError(`${name}: case ${id} has no expected value`);
      const pair = [
        scoringText(output ? output(raw) : raw, 'output', name, id),
        scoringText(expected ? expected(reference) : reference, 'expected', name, id),
      ];
      checkTexts(pair, name);
      let reply: EmbeddingReply;
      ctx.signal.throwIfAborted();
      try {
        reply = await model.embed(pair, ctx.signal);
      } catch (cause) {
        if (isMeteredResponseError(cause)) recordReplyUsage(cause, ctx, subject);
        ctx.signal.throwIfAborted();
        throw modelCallFailed(subject, cause);
      }
      const usage = readPortUsage(reply, subject, 'cause');
      if (usage !== undefined) ctx.addUsage(usage);
      ctx.signal.throwIfAborted();
      const vectors = snapshotReplyVectors(reply, subject);
      ctx.signal.throwIfAborted();
      const value = cosine(vectors[0] as number[], vectors[1] as number[], subject);
      return { value, pass: value >= threshold };
    },
  };
}
