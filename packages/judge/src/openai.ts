import {
  infrastructureError,
  type ModelClient,
  type ModelMessage,
  type ModelReply,
  type ModelRequest,
  type TokenUsage,
} from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, isPlainObject, trimText } from '@trialkit/core/util';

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
  /** A compatible server can omit `choices`, for example in an error reply with status 200. */
  choices?:
    | {
        message?: { content?: string | null; refusal?: string | null } | null;
        finish_reason?: string | null;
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

/**
 * The part of an `openai` client (v4.55 to v7) that `openaiModel` calls. The SDK's `OpenAI` class fits
 * it, and so does a hand-written test double.
 */
export interface OpenaiChatClient {
  /** The server that the client calls, for example `https://openrouter.ai/api/v1`. */
  baseURL?: string;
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

const OPTIONS = optionNames<OpenaiModelOptions>({
  client: true,
  model: true,
  id: true,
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
 * Makes a `ModelClient` that calls Chat Completions through the app's `openai` client.
 * It does not retry and does not stream: the SDK owns transport retries.
 */
export function openaiModel(options: OpenaiModelOptions): ModelClient {
  rejectUnknownKeys('openaiModel', options, OPTIONS);
  const { client, model, maxOutputTokensParam = 'max_completion_tokens' } = options;
  const id = options.id ?? `${serverName(client.baseURL)}:${model}`;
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
      const body = toBody(model, maxOutputTokensParam, request);
      const completion = await client.chat.completions.create(body, { signal });
      return toReply(id, completion, request.jsonSchema !== undefined);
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
      `openaiModel: the baseURL of the client must be a URL with a host, got ${describeValue(baseURL)}. Fix it, or set id`,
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
  if (jsonSchema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: jsonSchema.name, schema: jsonSchema.schema, strict: true },
    };
  }
  return body;
}

function toReply(id: string, completion: OpenaiChatReply, wantsJson: boolean): ModelReply {
  // The SDK returns a body that is not JSON (a proxy's error page) as a string, so the shape is not
  // guaranteed, whatever the types say. Such a reply is no answer of the model: it is about
  // infrastructure, so a trial that ends with it is in `error`, not in `fail`.
  const choice = Array.isArray(completion?.choices) ? completion.choices[0] : undefined;
  if (!choice) throw infrastructureError(`${id}: the reply has no choices`);
  if (!isPlainObject(choice.message)) throw infrastructureError(`${id}: the reply has no message`);
  if (typeof completion.model !== 'string' || completion.model === '') {
    throw infrastructureError(`${id}: the reply has no model`);
  }
  const text = replyText(id, choice.message, choice.finish_reason);
  const reply: ModelReply = { text, model: completion.model };
  if (wantsJson) {
    const parsed = parseJson(text);
    if (parsed) reply.json = parsed.value;
  }
  const usage = toUsage(completion.usage);
  if (usage) reply.usage = usage;
  return reply;
}

function replyText(id: string, message: Record<string, unknown>, finishReason: unknown): string {
  const { content, refusal } = message;
  const text = typeof content === 'string' ? content : '';
  if (trimText(text) !== '') return text;
  let detail = '';
  if (typeof refusal === 'string' && refusal !== '') detail = `refusal: ${describeValue(refusal)}`;
  if (typeof finishReason === 'string') {
    detail += `${detail === '' ? '' : '; '}finish_reason: ${describeValue(finishReason)}`;
  }
  const suffix = detail === '' ? '' : ` (${detail})`;
  throw infrastructureError(`${id}: the reply has no text content${suffix}`);
}

/** Parses strictly. Returns nothing when the text is not JSON; the judge decides what that means. */
function parseJson(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

function toUsage(usage: OpenaiChatReply['usage']): TokenUsage | undefined {
  const inputTokens = usage?.prompt_tokens;
  const outputTokens = usage?.completion_tokens;
  const result: TokenUsage = {};
  if (typeof inputTokens === 'number') result.inputTokens = inputTokens;
  if (typeof outputTokens === 'number') result.outputTokens = outputTokens;
  if (typeof usage?.prompt_tokens_details?.cached_tokens === 'number')
    result.cachedInputTokens = usage.prompt_tokens_details.cached_tokens;
  if (typeof usage?.completion_tokens_details?.reasoning_tokens === 'number')
    result.reasoningTokens = usage.completion_tokens_details.reasoning_tokens;
  if (typeof usage?.cost === 'number') result.cost = usage.cost;
  return Object.keys(result).length > 0 ? result : undefined;
}
