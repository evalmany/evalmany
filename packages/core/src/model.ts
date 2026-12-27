import { describeValue } from './text.js';
import type { TokenUsage } from './types.js';

/**
 * The port to a model provider. Only judges and model-based scorers use it; the task calls the
 * app's own client. Adapters: `openaiModel` from `@evalmany/judge/openai` (also Databricks Unity
 * Gateway, OpenRouter, vLLM and other OpenAI-compatible servers), `aiSdkModel` from
 * `@evalmany/judge/ai-sdk`, or `fromFunction`.
 */
export interface ModelClient {
  /** `<provider>:<model>`, for example `openrouter:z-ai/glm-5.3-flash`. Judge scores record it. */
  readonly id: string;
  generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelReply>;
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ModelRequest {
  messages: readonly ModelMessage[];
  /** Ask for JSON that matches this JSON Schema, when the provider supports structured output. */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  temperature?: number;
  maxOutputTokens?: number;
}

export interface ModelReply {
  text: string;
  /** The parsed JSON, when the provider returned structured output. */
  json?: unknown;
  /** The model that answered, as the provider reports it. */
  model: string;
  usage?: TokenUsage;
}

/**
 * Makes a `ModelClient` from any function, for a client that has no adapter. The function can
 * return the reply or a promise of it; a throw becomes a rejection.
 */
export function fromFunction(
  id: string,
  generate: (request: ModelRequest, signal?: AbortSignal) => ModelReply | Promise<ModelReply>,
): ModelClient {
  if (typeof id !== 'string' || id === '')
    throw new TypeError(`fromFunction: id must be a non-empty string, got ${describeValue(id)}`);
  if (typeof generate !== 'function')
    throw new TypeError(
      `fromFunction: generate must be a function, got ${describeValue(generate)}`,
    );
  return { id, generate: async (request, signal) => generate(request, signal) };
}
