import {
  infrastructureError,
  type ModelClient,
  type ModelMessage,
  type ModelReply,
  type ModelRequest,
  type TokenUsage,
} from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';

/**
 * The request body that `openaiModel` sends. It is a local type, so the declarations of this module
 * do not import `openai`.
 */
export interface OpenAIChatBody {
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
export interface OpenAIChatReply {
  model: string;
  /** A compatible server can omit `choices`, for example in an error reply with status 200. */
  choices?: { message: { content?: string | null } }[] | null;
  usage?: {
    prompt_tokens?: number | null;
    completion_tokens?: number | null;
    prompt_tokens_details?: { cached_tokens?: number | null } | null;
    completion_tokens_details?: { reasoning_tokens?: number | null } | null;
    cost?: number | null;
  } | null;
}

/** The request options that `openaiModel` sets. */
export interface OpenAIRequestOptions {
  signal?: AbortSignal | undefined;
}

/**
 * The part of an `openai` client (v6 or v7) that `openaiModel` calls. The SDK's `OpenAI` class fits
 * it, and so does a hand-written test double.
 */
export interface OpenAIChatClient {
  /** The server that the client calls, for example `https://openrouter.ai/api/v1`. */
  baseURL?: string;
  chat: {
    completions: {
      create(body: OpenAIChatBody, options?: OpenAIRequestOptions): Promise<OpenAIChatReply>;
    };
  };
}

export type MaxOutputTokensParam = 'max_tokens' | 'max_completion_tokens';

export interface OpenAIModelOptions {
  /**
   * The app's `openai` client. Its `baseURL` selects the server: OpenAI, Databricks Unity Gateway
   * (`<workspace URL>/ai-gateway/mlflow/v1`), OpenRouter, vLLM or another compatible server.
   */
  client: OpenAIChatClient;
  /** The model name that the server expects, for example `gpt-5-mini`. */
  model: string;
  /**
   * The id that judge scores record. Default: `<server>:<model>`, where the server comes from the
   * host of the `baseURL` of the client: `openai` (api.openai.com), `openrouter` (openrouter.ai),
   * `databricks` (a Databricks workspace), or else the first label of the host, for example
   * `localhost`. A client without a `baseURL` gives `openai`. Set `id` to name the server yourself.
   */
  id?: string;
  /**
   * The request field that carries `maxOutputTokens`. Default: `max_completion_tokens`.
   * Use `max_tokens` for a server that does not accept the newer field.
   */
  maxOutputTokensParam?: MaxOutputTokensParam;
}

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
export function openaiModel(options: OpenAIModelOptions): ModelClient {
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
  const host = URL.canParse(baseURL) ? new URL(baseURL).hostname : '';
  if (host === '') {
    throw new TypeError(
      `openaiModel: the baseURL of the client must be a URL with a host, got ${describeValue(baseURL)}. Fix it, or set id`,
    );
  }
  const known = SERVERS.find(([domain]) => host === domain || host.endsWith(`.${domain}`));
  const [firstLabel = host] = host.split('.');
  return known ? known[1] : firstLabel;
}

function toBody(
  model: string,
  maxOutputTokensParam: MaxOutputTokensParam,
  request: ModelRequest,
): OpenAIChatBody {
  const { messages, jsonSchema, temperature, maxOutputTokens } = request;
  const body: OpenAIChatBody = {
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

function toReply(id: string, completion: OpenAIChatReply, wantsJson: boolean): ModelReply {
  // The SDK returns a body that is not JSON (a proxy's error page) as a string, so the shape is not
  // guaranteed, whatever the types say. Such a reply is no answer of the model: it is about
  // infrastructure, so a trial that ends with it is in `error`, not in `fail`.
  const choice = completion?.choices?.[0];
  if (!choice) throw infrastructureError(`${id}: the reply has no choices`);
  const text = choice.message.content ?? '';
  const reply: ModelReply = { text, model: completion.model };
  if (wantsJson) {
    const parsed = parseJson(text);
    if (parsed) reply.json = parsed.value;
  }
  const usage = toUsage(completion.usage);
  if (usage) reply.usage = usage;
  return reply;
}

/** Parses strictly. Returns nothing when the text is not JSON; the judge decides what that means. */
function parseJson(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

function toUsage(usage: OpenAIChatReply['usage']): TokenUsage | undefined {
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
