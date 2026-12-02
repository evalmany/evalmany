import {
  infrastructureError,
  type ModelClient,
  type ModelReply,
  type ModelRequest,
  type TokenUsage,
} from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, misuseError, trimText } from '@trialkit/core/util';
import { addJson, tokenCount, tokenUsage } from './model-reply.js';
import { MeteredResponseError } from './reply.js';

// A consumer can export an inferred model client without importing the core peer directly.
export type { ModelClient } from '@trialkit/core';

interface AnthropicBody {
  model: string;
  max_tokens: number;
  messages: { role: 'user' | 'assistant'; content: string }[];
  system?: string;
  output_config?: { format: { type: 'json_schema'; schema: Record<string, unknown> } };
}

interface AnthropicReply {
  model: string;
  stop_reason: string | null;
  content: { type: string; text?: string }[];
  usage?: {
    input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    output_tokens?: number | null;
  } | null;
}

/** The part of an Anthropic SDK client that the adapter calls. */
export interface AnthropicClient {
  messages: {
    create(
      body: AnthropicBody,
      options?: { signal?: AbortSignal | undefined },
    ): Promise<AnthropicReply>;
  };
}

export interface AnthropicModelOptions {
  /** The app's Anthropic SDK client. The SDK owns retries. */
  client: AnthropicClient;
  /** The provider's model name. */
  model: string;
  /** Default: `anthropic:<model>`. Set an id for another route, such as Bedrock. */
  id?: string | undefined;
}

const OPTIONS = optionNames<AnthropicModelOptions>({ client: true, model: true, id: true });

/** Makes a text-only model client for the Anthropic Messages API. */
export function anthropicModel(options: AnthropicModelOptions): ModelClient {
  rejectUnknownKeys('anthropicModel', options, OPTIONS);
  const { client, model } = options;
  if (typeof client?.messages?.create !== 'function') {
    throw new TypeError(
      `anthropicModel: client must have messages.create, got ${describeValue(client)}`,
    );
  }
  const id = options.id ?? `anthropic:${model}`;
  for (const [option, value] of [
    ['model', model],
    ['id', id],
  ] as const) {
    if (typeof value !== 'string' || value === '') {
      throw new TypeError(
        `anthropicModel: ${option} must be a non-empty string, got ${describeValue(value)}`,
      );
    }
  }
  return {
    id,
    async generate(request, signal) {
      const message = await client.messages.create(toBody(model, request), { signal });
      return toReply(id, message, request.jsonSchema !== undefined);
    },
  };
}

function toBody(model: string, request: ModelRequest): AnthropicBody {
  const systems: string[] = [];
  const messages: AnthropicBody['messages'] = [];
  for (const { role, content } of request.messages) {
    if (role === 'system') {
      if (messages.length > 0) {
        throw misuseError(
          'anthropicModel: system messages must precede user and assistant messages',
        );
      }
      systems.push(content);
    } else {
      messages.push({ role, content });
    }
  }
  const body: AnthropicBody = { model, messages, max_tokens: request.maxOutputTokens ?? 4096 };
  if (systems.length > 0) body.system = systems.join('\n\n');
  if (request.temperature !== undefined) {
    throw misuseError(
      `anthropicModel: the API version 2026-10-21 refuses temperature, got ${describeValue(request.temperature)}. Leave temperature unset`,
    );
  }
  if (request.jsonSchema) {
    body.output_config = { format: { type: 'json_schema', schema: request.jsonSchema.schema } };
  }
  return body;
}

function toReply(id: string, message: AnthropicReply, wantsJson: boolean): ModelReply {
  const usage = toUsage(message?.usage);
  try {
    if (message?.stop_reason !== 'end_turn' && message?.stop_reason !== 'stop_sequence') {
      throw infrastructureError(`${id}: stop_reason: ${describeValue(message?.stop_reason)}`);
    }
    if (typeof message.model !== 'string' || message.model === '') {
      throw infrastructureError(`${id}: the reply has no model`);
    }
    let text = '';
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block && block.type === 'text' && typeof block.text === 'string') text += block.text;
    }
    if (trimText(text) === '') throw infrastructureError(`${id}: the reply has no text content`);
    const reply = addJson({ text, model: message.model }, wantsJson);
    if (usage) reply.usage = usage;
    return reply;
  } catch (cause) {
    throw new MeteredResponseError(cause, usage);
  }
}

function toUsage(usage: AnthropicReply['usage']): TokenUsage | undefined {
  const input = tokenCount(usage?.input_tokens);
  const created = tokenCount(usage?.cache_creation_input_tokens);
  const cached = tokenCount(usage?.cache_read_input_tokens);
  const output = tokenCount(usage?.output_tokens);
  let total: number | undefined;
  if (input !== undefined || created !== undefined || cached !== undefined) {
    total = tokenCount((input ?? 0) + (created ?? 0) + (cached ?? 0));
  }
  return tokenUsage({ inputTokens: total, cachedInputTokens: cached, outputTokens: output });
}
