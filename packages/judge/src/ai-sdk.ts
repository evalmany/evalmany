import type { ModelClient, ModelReply, ModelRequest, TokenUsage } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue } from '@trialkit/core/util';
import {
  generateText,
  jsonSchema,
  type LanguageModel,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
} from 'ai';

/**
 * An AI SDK language model, or the id of a model that the AI SDK's default provider serves.
 * It is a local type, so the declarations of this module do not import `ai`. A `LanguageModel`
 * from `ai` 6 or 7 fits it, for example `anthropic('claude-haiku-5.5')` from `@ai-sdk/anthropic`.
 */
export type AiSdkLanguageModel =
  | string
  | {
      readonly specificationVersion: string;
      readonly provider: string;
      readonly modelId: string;
    };

export interface AiSdkModelOptions {
  /** The model to call. */
  model: AiSdkLanguageModel;
  /**
   * The id that judge scores record. Default: `<provider>:<model id>`, where the provider is the
   * part of the `provider` of the model before the first dot, for example
   * `anthropic:claude-haiku-5.5`. A model that is a string gets `gateway:<model>`. Set it to name
   * another route, for example `bedrock:<model>`.
   */
  id?: string | undefined;
}

const OPTIONS = optionNames<AiSdkModelOptions>({ model: true, id: true });

/** The part of an AI SDK result that this adapter reads. */
interface Generated {
  text: string;
  modelId: string | undefined;
  usage:
    | {
        inputTokens?: number | undefined;
        outputTokens?: number | undefined;
        cachedInputTokens?: number | undefined;
        reasoningTokens?: number | undefined;
        inputTokenDetails?: { cacheReadTokens?: number | undefined } | undefined;
        outputTokenDetails?: { reasoningTokens?: number | undefined } | undefined;
      }
    | undefined;
}

type JsonSchemaRequest = NonNullable<ModelRequest['jsonSchema']>;

/**
 * Makes a `ModelClient` that calls `generateText` of the AI SDK (`ai` 6 or 7). With a JSON schema
 * in the request, it asks for structured output. The AI SDK owns transport retries.
 */
export function aiSdkModel(options: AiSdkModelOptions): ModelClient {
  rejectUnknownKeys('aiSdkModel', options, OPTIONS);
  const { model } = options;
  const requestedModel = typeof model === 'string' ? model : model?.modelId;
  if (typeof requestedModel !== 'string' || requestedModel === '') {
    throw new TypeError(
      `aiSdkModel: model must be a non-empty string or a language model that has a modelId, got ${describeValue(requestedModel)}`,
    );
  }
  const id = options.id ?? defaultId(model);
  if (typeof id !== 'string' || id === '') {
    throw new TypeError(`aiSdkModel: id must be a non-empty string, got ${describeValue(id)}`);
  }
  return {
    id,
    async generate(request, signal) {
      const settings = {
        model: model as LanguageModel,
        messages: request.messages.map(({ role, content }) => ({ role, content })),
        // Judge templates write the messages, so a system message is trusted input. `ai` 7 rejects
        // a system message in `messages` unless this is true, and `ai` 6 logs a warning.
        allowSystemInMessages: true,
        ...(request.temperature !== undefined && { temperature: request.temperature }),
        ...(request.maxOutputTokens !== undefined && { maxOutputTokens: request.maxOutputTokens }),
        ...(signal !== undefined && { abortSignal: signal }),
      };
      if (request.jsonSchema === undefined) {
        const result = await generateText(settings);
        return toReply(readResult(result), requestedModel);
      }
      return generateJson(settings, request.jsonSchema, requestedModel);
    },
  };
}

/**
 * `<provider>:<model id>`. The provider of an AI SDK model is `<name>.<kind>`, for example
 * `anthropic.messages`. The AI SDK sends a model that is a string to the AI Gateway.
 */
function defaultId(model: AiSdkLanguageModel): string {
  if (typeof model === 'string') return `gateway:${model}`;
  return `${model.provider.split('.')[0]}:${model.modelId}`;
}

async function generateJson(
  settings: Parameters<typeof generateText>[0],
  { name, schema }: JsonSchemaRequest,
  requestedModel: string,
): Promise<ModelReply> {
  const output = Output.object({
    name,
    schema: jsonSchema(schema as Parameters<typeof jsonSchema>[0]),
  });
  try {
    const result = await generateText({ ...settings, output });
    const reply = toReply(readResult(result), requestedModel);
    return readOutput(result, reply);
  } catch (error) {
    // The text is not JSON. Keep it, so that the judge decides what an unreadable reply means.
    if (NoObjectGeneratedError.isInstance(error)) {
      const { text = '', response, usage } = error;
      return toReply({ text, modelId: response?.modelId, usage }, requestedModel);
    }
    throw error;
  }
}

/**
 * Reads `totalUsage`, the tokens of all steps, so that both majors count the same. `usage` is the
 * last step in `ai` 6 and the total in `ai` 7.
 */
function readResult(result: {
  text: string;
  totalUsage: Generated['usage'];
  response: { modelId: string };
}): Generated {
  return { text: result.text, modelId: result.response.modelId, usage: result.totalUsage };
}

/** Adds the parsed output to the reply. The SDK has none when the model returned no usable text. */
function readOutput(result: { readonly output: unknown }, reply: ModelReply): ModelReply {
  try {
    return { ...reply, json: result.output };
  } catch (error) {
    if (NoOutputGeneratedError.isInstance(error)) return reply;
    throw error;
  }
}

function toReply({ text, modelId, usage }: Generated, requestedModel: string): ModelReply {
  const reply: ModelReply = { text, model: modelId ?? requestedModel };
  const tokens = toUsage(usage);
  if (tokens) reply.usage = tokens;
  return reply;
}

function toUsage(usage: Generated['usage']): TokenUsage | undefined {
  const result: TokenUsage = {};
  if (typeof usage?.inputTokens === 'number') result.inputTokens = usage.inputTokens;
  if (typeof usage?.outputTokens === 'number') result.outputTokens = usage.outputTokens;
  const cached = usage?.cachedInputTokens ?? usage?.inputTokenDetails?.cacheReadTokens;
  const reasoning = usage?.reasoningTokens ?? usage?.outputTokenDetails?.reasoningTokens;
  if (typeof cached === 'number') result.cachedInputTokens = cached;
  if (typeof reasoning === 'number') result.reasoningTokens = reasoning;
  return Object.keys(result).length > 0 ? result : undefined;
}
