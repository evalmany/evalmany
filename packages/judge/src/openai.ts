import {
  type DecisionClient,
  infrastructureError,
  type ModelClient,
  type ModelMessage,
  type ModelReply,
  type ModelRequest,
  type TokenUsage,
  type TranscriptionClient,
} from '@evalmany/core';
import { MeteredResponseError, optionNames, rejectUnknownKeys } from '@evalmany/core/internal';
import { describeValue, isPlainObject, misuseError, trimText } from '@evalmany/core/util';
import { decisionHttp } from './decision-http.js';
import { decisionPost } from './decision-transport.js';
import { type EmbeddingClient, openaiEmbedding } from './embedding.js';
import { addJson, tokenUsage } from './model-reply.js';
import { checkOpenaiKey, describeRedacted, openaiBaseUrl } from './openai-connection.js';
import { transcriptionClient } from './transcription.js';
import type { VisionModelClient } from './vision.js';
import { type TextPart, type VisionPart, visionPart } from './vision-parts.js';

export type { DecisionClient, TranscriptionClient } from '@evalmany/core';
export { type OpenaiDecisionsOptions, openaiDecisions } from './openai-decisions.js';

/**
 * The request body that `openaiModel` sends. It is a local type, so the declarations of this module
 * do not import `openai`.
 */
export interface OpenaiChatBody {
  model: string;
  messages: ModelMessage[];
  temperature?: number;
  max_completion_tokens?: number;
  max_tokens?: number;
  response_format?: {
    type: 'json_schema';
    json_schema: { name: string; schema: Record<string, unknown>; strict: true };
  };
}

/** The fields of a chat completion that `openaiModel` reads. */
export interface OpenaiChatReply {
  model: string;
  error?: unknown;
  /** A compatible server can omit `choices`, for example in an error reply with status 200. */
  choices?:
    | {
        message?: { content?: string | null; refusal?: string | null } | null;
        finish_reason?: string | null;
        error?: unknown;
      }[]
    | null;
  usage?: {
    prompt_tokens?: number | null;
    completion_tokens?: number | null;
    prompt_tokens_details?: { cached_tokens?: number | null } | null;
    completion_tokens_details?: { reasoning_tokens?: number | null } | null;
    cost?: number | null;
  } | null;
}

/** The request options that `openaiModel` sets. */
export interface OpenaiRequestOptions {
  signal?: AbortSignal | undefined;
}

interface ResponsesBody {
  model: string;
  input: ModelMessage[];
  store: false;
  temperature?: number;
  max_output_tokens?: number;
  text?: {
    format: { type: 'json_schema'; name: string; schema: Record<string, unknown>; strict: true };
  };
}

interface ResponsesReply {
  model?: string;
  status?: string | null;
  incomplete_details?: { reason?: string | null } | null;
  error?: { code?: string; message?: string } | null;
  output?: { type: string; content?: { type: string; text?: string; refusal?: string }[] }[];
  usage?: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    input_tokens_details?: { cached_tokens?: number | null } | null;
    output_tokens_details?: { reasoning_tokens?: number | null } | null;
  } | null;
}

interface ResponsesClient {
  create(body: ResponsesBody, options?: OpenaiRequestOptions): Promise<ResponsesReply>;
}

/**
 * The part of an `openai` client (v4.55 to v7) that `openaiModel` calls. The SDK's `OpenAI` class fits
 * it, and so does a hand-written test double.
 */
export interface OpenaiChatClient {
  /** The server that the client calls, for example `https://openrouter.ai/api/v1`. */
  baseURL?: string;
  /** Responses exists on OpenAI clients from 4.87.0 onward. */
  responses?: unknown;
  chat: {
    completions: {
      create(body: OpenaiChatBody, options?: OpenaiRequestOptions): Promise<OpenaiChatReply>;
    };
  };
}

export type MaxOutputTokensParam = 'max_tokens' | 'max_completion_tokens';

export interface OpenaiModelOptions {
  /**
   * The app's `openai` client. Its `baseURL` selects the server: OpenAI, Databricks Unity Gateway
   * (`<workspace URL>/ai-gateway/mlflow/v1`), OpenRouter, vLLM or another compatible server.
   */
  client: OpenaiChatClient;
  /** The model name that the server expects, for example `z-ai/glm-5.3-flash`. */
  model: string;
  /** The endpoint dialect. Default: `chat`. Responses needs openai 4.87.0 or later. */
  api?: 'chat' | 'responses' | undefined;
  /**
   * The id that judge scores record. Default: `<server>:<model>`, where the server comes from the
   * host of the `baseURL` of the client: `openai` (api.openai.com), `openrouter` (openrouter.ai),
   * `databricks` (a Databricks workspace), or else the first label of the host, for example
   * `localhost`. A client without a `baseURL` gives `openai`. Set `id` to name the server yourself.
   */
  id?: string | undefined;
  /**
   * The request field that carries `maxOutputTokens`. Default: `max_completion_tokens`.
   * Use `max_tokens` for a server that does not accept the newer field.
   */
  maxOutputTokensParam?: MaxOutputTokensParam | undefined;
}

const MODEL_TO_PORT = {
  text: 'model',
  decisions: 'decisions',
  vision: 'vision',
  embedding: 'embedding',
  transcription: 'transcription',
} as const;
type ModelKey = keyof typeof MODEL_TO_PORT;
type CompatibleModels = Partial<Record<ModelKey, string>>;

/** Settings shared by the configured OpenAI-compatible ports. */
export interface OpenaiCompatibleOptions<Models extends CompatibleModels = CompatibleModels> {
  baseURL: string;
  apiKey: string;
  models: Models;
  headers?: Readonly<Record<string, string>> | undefined;
  requestTimeoutMs?: number | undefined;
  fetch?: typeof fetch | undefined;
}

interface CompatiblePorts {
  model: ModelClient;
  decisions: DecisionClient;
  vision: VisionModelClient;
  embedding: EmbeddingClient;
  transcription: TranscriptionClient;
}

/** Only ports whose model ids are supplied. */
export type OpenaiCompatiblePorts<Models extends CompatibleModels> = {
  [Key in keyof Models as Key extends ModelKey
    ? (typeof MODEL_TO_PORT)[Key]
    : never]: CompatiblePorts[(typeof MODEL_TO_PORT)[Key & ModelKey]];
};

const COMPATIBLE = 'openaiCompatible';
const COMPATIBLE_OPTIONS = optionNames<OpenaiCompatibleOptions>({
  baseURL: true,
  apiKey: true,
  models: true,
  headers: true,
  requestTimeoutMs: true,
  fetch: true,
});

function readModelIds(raw: unknown): CompatibleModels {
  const isModelMap = isPlainObject(raw);
  const keys = isModelMap ? Reflect.ownKeys(raw) : [];
  if (!isModelMap || keys.length === 0)
    throw misuseError(`${COMPATIBLE}: models must be a nonempty object, got ${describeValue(raw)}`);
  const models: CompatibleModels = {};
  for (const key of keys) {
    const value: unknown = Reflect.get(raw, key);
    if (!Object.hasOwn(MODEL_TO_PORT, key)) {
      const name = typeof key === 'string' ? key : describeValue(key);
      throw misuseError(
        `${COMPATIBLE}: unknown model option models.${name}, got ${describeValue(value)}`,
      );
    }
    if (typeof value !== 'string' || trimText(value) === '')
      throw misuseError(
        `${COMPATIBLE}: models.${String(key)} must be a nonblank string, got ${describeValue(value)}`,
      );
    models[key as ModelKey] = value;
  }
  return models;
}

function fetchWithHeaders(send: typeof fetch, raw: unknown): typeof fetch {
  if (raw === undefined) return send;
  if (!isPlainObject(raw))
    throw misuseError(`${COMPATIBLE}: headers must be an object of HTTP fields`);
  const headers: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    const name = key.toLowerCase();
    if (
      !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(key) ||
      typeof value !== 'string' ||
      /[^\t -~]/u.test(value)
    )
      throw misuseError(
        `${COMPATIBLE}: headers field ${describeValue(key)} must be a valid HTTP field with an ASCII string value`,
      );
    if (name === 'authorization' || name === 'content-type' || Object.hasOwn(headers, name))
      throw misuseError(
        `${COMPATIBLE}: headers field ${describeValue(key)} is reserved or repeated`,
      );
    headers[name] = value.replace(/^[\t ]+|[\t ]+$/gu, '');
  }
  Object.freeze(headers);
  return (input, init) => {
    const effective = new Headers(init?.headers);
    for (const [name, value] of Object.entries(headers)) effective.set(name, value);
    return send(input, { ...init, headers: effective });
  };
}

type VisionChatPart = TextPart | { type: 'image_url'; image_url: { url: string } };

function visionChatParts(parts: readonly VisionPart[], id: string): VisionChatPart[] {
  if (!Array.isArray(parts))
    throw misuseError(`${id}: parts must be an array of text and image parts`);
  const invalid = (place: string, rule: string): never => {
    throw misuseError(`${id}: ${place} must be ${rule}`);
  };
  return Array.from(parts, (raw: unknown, index) => {
    const part = visionPart(raw, `parts[${index}]`, invalid, false);
    if (part.type === 'text') return part;
    const { bytes, mediaType } = part;
    // The chunk size is a multiple of three so only the final chunk has base64 padding.
    const chunks = [`data:${mediaType};base64,`];
    for (let offset = 0; offset < bytes.length; offset += 24_576)
      chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24_576))));
    return { type: 'image_url', image_url: { url: chunks.join('') } };
  });
}

/** Builds the configured model ports from one endpoint, without a provider SDK. */
export function openaiCompatible<Models extends CompatibleModels>(
  options: OpenaiCompatibleOptions<Models>,
): OpenaiCompatiblePorts<Models>;
export function openaiCompatible(options: OpenaiCompatibleOptions): Partial<CompatiblePorts> {
  if (typeof options !== 'object' || options === null || Array.isArray(options))
    throw misuseError(`${COMPATIBLE}: options must be an object`);
  try {
    rejectUnknownKeys(COMPATIBLE, options, COMPATIBLE_OPTIONS);
  } catch (cause) {
    if (cause instanceof TypeError) throw misuseError(cause.message);
    throw cause;
  }
  const { text, decisions, vision, embedding, transcription } = readModelIds(options.models);
  const {
    apiKey,
    headers,
    fetch: fetchOption = globalThis.fetch,
    requestTimeoutMs = 120_000,
  } = options;
  const baseURL = openaiBaseUrl(COMPATIBLE, options.baseURL);
  checkOpenaiKey(COMPATIBLE, apiKey);
  if (typeof fetchOption !== 'function')
    throw misuseError(`${COMPATIBLE}: fetch must be a function, got ${describeValue(fetchOption)}`);
  if (
    !Number.isFinite(requestTimeoutMs) ||
    requestTimeoutMs <= 0 ||
    requestTimeoutMs > 2_147_483_647
  )
    throw misuseError(
      `${COMPATIBLE}: requestTimeoutMs must be a finite number above 0 and at most 2147483647, got ${describeValue(requestTimeoutMs)}`,
    );
  const send = fetchWithHeaders(fetchOption, headers);
  const connection = { apiKey, baseURL, fetch: send, requestTimeoutMs };
  const ports: Partial<CompatiblePorts> = {};
  if (decisions !== undefined)
    ports.decisions = decisionHttp('openai', { ...connection, model: decisions });
  if (embedding !== undefined)
    ports.embedding = openaiEmbedding({ ...connection, model: embedding });
  if (transcription !== undefined)
    ports.transcription = transcriptionClient({ ...connection, model: transcription });
  if (text === undefined && vision === undefined) return ports;

  const name = serverName(baseURL);
  const url = `${baseURL}/chat/completions`;
  const postChat = (
    id: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<OpenaiChatReply> =>
    decisionPost({
      id,
      url,
      baseURL,
      apiKey,
      body,
      send,
      timeoutMs: requestTimeoutMs,
      signal,
    }) as Promise<OpenaiChatReply>;
  if (text !== undefined) {
    const id = `${name}:${text}`;
    const client: OpenaiChatClient = {
      chat: { completions: { create: (body, request) => postChat(id, body, request?.signal) } },
    };
    ports.model = openaiModel({ client, id, model: text });
  }
  if (vision !== undefined) {
    const id = `${name}:${vision}`;
    ports.vision = {
      id,
      async generate({ system, parts, jsonSchema }, signal) {
        signal?.throwIfAborted();
        const body = {
          model: vision,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: visionChatParts(parts, id) },
          ],
          response_format: chatFormat(jsonSchema),
        };
        const completion = await postChat(id, body, signal);
        signal?.throwIfAborted();
        return toReply(id, completion, true);
      },
    };
  }
  return ports;
}

const OPTIONS = optionNames<OpenaiModelOptions>({
  client: true,
  model: true,
  id: true,
  api: true,
  maxOutputTokensParam: true,
});

/** A domain, which also covers its subdomains, and the name that ids give to its servers. */
const SERVERS: readonly (readonly [domain: string, name: string])[] = [
  ['api.openai.com', 'openai'],
  ['openrouter.ai', 'openrouter'],
  ['databricks.com', 'databricks'],
  ['azuredatabricks.net', 'databricks'],
];

/**
 * Makes a `ModelClient` for Chat Completions or Responses through the app's `openai` client.
 * The SDK owns transport retries.
 */
export function openaiModel(options: OpenaiModelOptions): ModelClient {
  rejectUnknownKeys('openaiModel', options, OPTIONS);
  const { client, model, maxOutputTokensParam = 'max_completion_tokens' } = options;
  const id = options.id ?? `${serverName(client.baseURL)}:${model}`;
  const api = options.api ?? 'chat';
  if (api !== 'chat' && api !== 'responses') {
    throw new TypeError(
      `openaiModel: api must be "chat" or "responses", got ${describeValue(api)}`,
    );
  }
  if (maxOutputTokensParam !== 'max_tokens' && maxOutputTokensParam !== 'max_completion_tokens') {
    throw new TypeError(
      `openaiModel: maxOutputTokensParam must be "max_tokens" or "max_completion_tokens", got ${describeValue(maxOutputTokensParam)}`,
    );
  }
  if (api === 'responses' && options.maxOutputTokensParam !== undefined) {
    throw new TypeError(
      `openaiModel: maxOutputTokensParam is not supported with api "responses", got ${describeValue(options.maxOutputTokensParam)}`,
    );
  }
  const responses = client.responses as ResponsesClient | undefined;
  if (api === 'responses' && typeof responses?.create !== 'function') {
    throw new TypeError('openaiModel: api "responses" needs openai 4.87.0 or later');
  }
  for (const [option, value] of [
    ['model', model],
    ['id', id],
  ] as const) {
    if (typeof value !== 'string' || value === '') {
      throw new TypeError(
        `openaiModel: ${option} must be a non-empty string, got ${describeValue(value)}`,
      );
    }
  }
  return {
    id,
    async generate(request, signal) {
      try {
        if (api === 'responses' && responses) {
          const completion = await responses.create(toResponsesBody(model, request), { signal });
          signal?.throwIfAborted();
          return responsesReply(id, completion, request.jsonSchema !== undefined);
        }
        const body = toBody(model, maxOutputTokensParam, request);
        const completion = await client.chat.completions.create(body, { signal });
        signal?.throwIfAborted();
        return toReply(id, completion, request.jsonSchema !== undefined);
      } catch (error) {
        signal?.throwIfAborted();
        if (
          typeof error === 'object' &&
          error !== null &&
          'name' in error &&
          error.name === 'SyntaxError'
        )
          throw infrastructureError(`${id}: the reply is not JSON`, { cause: error });
        throw error;
      }
    },
  };
}

/** The name of the server in an id, from the host of the `baseURL` of the client. */
function serverName(baseURL: string | undefined): string {
  if (baseURL === undefined) return 'openai';
  const parsed = URL.canParse(baseURL) ? new URL(baseURL) : undefined;
  const host = parsed?.hostname ?? '';
  if (host === '' || parsed === undefined) {
    throw new TypeError(
      `openaiModel: the baseURL of the client must be a URL with a host, got ${describeRedacted(baseURL, 'a redacted URL')}. Fix it, or set id`,
    );
  }
  if (host.startsWith('[') || /^(?:[0-9]+\.){3}[0-9]+$/.test(host)) return parsed.host;
  const known = SERVERS.find(([domain]) => host === domain || host.endsWith(`.${domain}`));
  const [firstLabel = host] = host.split('.');
  return known ? known[1] : firstLabel;
}

function toBody(
  model: string,
  maxOutputTokensParam: MaxOutputTokensParam,
  request: ModelRequest,
): OpenaiChatBody {
  const { messages, jsonSchema, temperature, maxOutputTokens } = request;
  const body: OpenaiChatBody = {
    model,
    messages: messages.map(({ role, content }) => ({ role, content })),
  };
  if (temperature !== undefined) body.temperature = temperature;
  if (maxOutputTokens !== undefined) body[maxOutputTokensParam] = maxOutputTokens;
  if (jsonSchema) body.response_format = chatFormat(jsonSchema);
  return body;
}

function chatFormat(
  jsonSchema: NonNullable<ModelRequest['jsonSchema']>,
): NonNullable<OpenaiChatBody['response_format']> {
  return {
    type: 'json_schema',
    json_schema: { name: jsonSchema.name, schema: jsonSchema.schema, strict: true },
  };
}

function toResponsesBody(model: string, request: ModelRequest): ResponsesBody {
  const { messages, jsonSchema, temperature, maxOutputTokens } = request;
  const body: ResponsesBody = {
    model,
    input: messages.map(({ role, content }) => ({ role, content })),
    store: false,
  };
  if (temperature !== undefined) body.temperature = temperature;
  if (maxOutputTokens !== undefined) body.max_output_tokens = maxOutputTokens;
  if (jsonSchema) {
    body.text = {
      format: {
        type: 'json_schema',
        name: jsonSchema.name,
        schema: jsonSchema.schema,
        strict: true,
      },
    };
  }
  return body;
}

function responseMessageText(
  id: string,
  content: { type: string; text?: string; refusal?: string }[],
): string {
  let text = '';
  for (const part of content) {
    if (!part) continue;
    if (part.type === 'refusal') {
      const refusal =
        typeof part.refusal === 'string' && part.refusal !== '' ? part.refusal : 'refused';
      throw infrastructureError(`${id}: refusal: ${describeValue(refusal)}`);
    }
    if (part.type === 'output_text' && typeof part.text === 'string') text += part.text;
  }
  return text;
}

function responsesText(id: string, response: ResponsesReply): string {
  let text = '';
  for (const item of Array.isArray(response.output) ? response.output : []) {
    if (item?.type === 'message' && Array.isArray(item.content)) {
      text += responseMessageText(id, item.content);
    }
  }
  if (trimText(text) === '') throw infrastructureError(`${id}: the reply has no text content`);
  return text;
}

function responsesReply(id: string, response: ResponsesReply, wantsJson: boolean): ModelReply {
  const usage = responsesUsage(response?.usage);
  try {
    if (response?.status !== 'completed') {
      const reason =
        response?.error?.message || response?.error?.code || response?.incomplete_details?.reason;
      throw infrastructureError(
        `${id}: response status ${describeValue(response?.status)}${reason ? `: ${reason}` : ''}`,
      );
    }
    if (typeof response.model !== 'string' || response.model === '') {
      throw infrastructureError(`${id}: the reply has no model`);
    }
    const reply = addJson({ text: responsesText(id, response), model: response.model }, wantsJson);
    if (usage) reply.usage = usage;
    return reply;
  } catch (cause) {
    throw new MeteredResponseError(cause, usage);
  }
}

function responsesUsage(usage: ResponsesReply['usage']): TokenUsage | undefined {
  return tokenUsage({
    inputTokens: usage?.input_tokens,
    outputTokens: usage?.output_tokens,
    cachedInputTokens: usage?.input_tokens_details?.cached_tokens,
    reasoningTokens: usage?.output_tokens_details?.reasoning_tokens,
  });
}

function toReply(id: string, completion: OpenaiChatReply, wantsJson: boolean): ModelReply {
  const usage = toUsage(completion?.usage);
  try {
    // SDKs can return a proxy's non-JSON body, whatever their declared response type says.
    const choice = Array.isArray(completion?.choices) ? completion.choices[0] : undefined;
    const envelopeError = completion?.error;
    const problem = isPlainObject(envelopeError) ? envelopeError : choice?.error;
    if (isPlainObject(problem)) throw chatProviderError(id, problem);
    if (!choice) throw infrastructureError(`${id}: the reply has no choices`);
    if (!isPlainObject(choice.message))
      throw infrastructureError(`${id}: the reply has no message`);
    if (typeof completion.model !== 'string' || completion.model === '') {
      throw infrastructureError(`${id}: the reply has no model`);
    }
    const text = replyText(id, choice.message, choice.finish_reason);
    const reply = addJson({ text, model: completion.model }, wantsJson);
    if (usage) reply.usage = usage;
    return reply;
  } catch (cause) {
    throw new MeteredResponseError(cause, usage);
  }
}

function chatProviderError(id: string, problem: Record<string, unknown>): Error {
  const { type, code, message } = problem;
  const label = typeof type === 'string' && type ? ` ${type}` : '';
  const status =
    (typeof code === 'number' && Number.isFinite(code)) || (typeof code === 'string' && code)
      ? ` ${code}`
      : '';
  const detail = typeof message === 'string' && message ? `: ${message}` : '';
  return infrastructureError(`${id}: provider error${label}${status}${detail}`);
}

function replyText(id: string, message: Record<string, unknown>, finishReason: unknown): string {
  const { content, refusal } = message;
  const text = typeof content === 'string' ? content : '';
  if (typeof refusal === 'string' && refusal !== '') {
    throw infrastructureError(`${id}: refusal: ${describeValue(refusal)}`);
  }
  if (typeof finishReason === 'string' && finishReason !== 'stop') {
    throw infrastructureError(`${id}: finish_reason: ${describeValue(finishReason)}`);
  }
  if (trimText(text) === '') throw infrastructureError(`${id}: the reply has no text content`);
  if (finishReason !== 'stop') {
    throw infrastructureError(`${id}: the reply has no finish_reason`);
  }
  return text;
}

function toUsage(usage: OpenaiChatReply['usage']): TokenUsage | undefined {
  return tokenUsage({
    inputTokens: usage?.prompt_tokens,
    outputTokens: usage?.completion_tokens,
    cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens,
    reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens,
    cost: usage?.cost,
  });
}
