import { isMisuse } from './errors.js';
import { misuse } from './marks.js';
import { type Span, type SpanAttributes, validateSpans } from './spans.js';
import { describeValue } from './util.js';

type Json = SpanAttributes[string];

interface ResponseMessage {
  readonly role: string;
  readonly content: unknown;
}

/** The AI SDK step fields the converter reads. No AI SDK package is required. */
interface Step {
  readonly model?: { readonly modelId?: string; readonly provider?: string };
  readonly response?: {
    readonly modelId?: string;
    readonly messages?: readonly { readonly role: string; readonly content: unknown }[];
  };
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
  readonly finishReason?: string;
  readonly toolCalls?: readonly {
    readonly toolName: string;
    readonly toolCallId: string;
    readonly input?: unknown;
    readonly invalid?: boolean;
    readonly error?: unknown;
  }[];
  readonly toolResults?: readonly { readonly toolCallId: string; readonly output?: unknown }[];
  readonly content?: readonly {
    readonly type: string;
    readonly toolCallId?: string;
    readonly invalid?: boolean;
    readonly error?: unknown;
  }[];
}

type Result = { readonly steps: readonly Step[] | PromiseLike<readonly Step[]> };

const PROVIDERS: Readonly<Record<string, string>> = {
  'openai.chat': 'openai',
  'openai.responses': 'openai',
  'anthropic.messages': 'anthropic',
  'google.generative-ai': 'google',
};

/** Convert finished generateText or streamText steps after consuming the stream. Content can be sensitive. */
export async function spansOf(result: Result): Promise<Span[]> {
  if (typeof result !== 'object' || result === null) {
    throw bad('result', 'an object', result);
  }
  let steps: unknown;
  try {
    steps = await own(result, 'steps');
  } catch (error) {
    throw misuse(new TypeError(`spansOf: steps rejected, got ${describeValue(error)}`));
  }
  if (!Array.isArray(steps)) throw bad('steps', 'an array', steps);
  const prefix = crypto.randomUUID();
  const spans: Span[] = [];
  let previous: readonly unknown[] | undefined;
  for (const item of steps) {
    const step = asRecord(item, 'step');
    const response = recordField(step, 'response');
    const rawMessages = response === undefined ? undefined : own(response, 'messages');
    const fresh = rawMessages === undefined ? undefined : freshMessages(rawMessages, previous);
    if (Array.isArray(rawMessages)) previous = rawMessages;
    const model = recordField(step, 'model');
    const modelId = model === undefined ? undefined : stringField(model, 'model.modelId');
    const spanId = `${prefix}-${spans.length.toString(36)}`;
    spans.push({
      name: modelId === undefined ? 'chat' : `chat ${modelId}`,
      spanId,
      attributes: chatAttributes(step, model, modelId, response, fresh),
      status: 'ok',
    });
    appendToolSpans(spans, step, spanId, prefix);
  }
  return finish(spans);
}

function chatAttributes(
  step: object,
  model: object | undefined,
  modelId: string | undefined,
  response: object | undefined,
  messages: readonly unknown[] | undefined,
): SpanAttributes {
  const attributes: Record<string, Json> = { 'gen_ai.operation.name': 'chat' };
  if (modelId !== undefined) attributes['gen_ai.request.model'] = modelId;
  const provider = model === undefined ? undefined : stringField(model, 'model.provider');
  if (provider !== undefined) {
    attributes['gen_ai.provider.name'] = Object.hasOwn(PROVIDERS, provider)
      ? (PROVIDERS[provider] as string)
      : provider;
  }
  const responseModel = response === undefined ? undefined : stringField(response, 'modelId');
  if (responseModel !== undefined) attributes['gen_ai.response.model'] = responseModel;
  const usage = recordField(step, 'usage');
  if (usage !== undefined) {
    const inputTokens = numberField(usage, 'usage.inputTokens');
    const outputTokens = numberField(usage, 'usage.outputTokens');
    if (inputTokens !== undefined) attributes['gen_ai.usage.input_tokens'] = inputTokens;
    if (outputTokens !== undefined) attributes['gen_ai.usage.output_tokens'] = outputTokens;
  }
  const reason = stringField(step, 'finishReason');
  if (reason !== undefined) attributes['gen_ai.response.finish_reasons'] = [finishReason(reason)];
  const assistant = assistantMessages(messages);
  if (assistant.length > 0) {
    attributes['gen_ai.output.messages'] = assistant.map((message) => ({
      role: 'assistant',
      parts: messageParts(message.content),
    }));
  }
  return attributes;
}

function appendToolSpans(spans: Span[], step: object, parentSpanId: string, prefix: string): void {
  const calls = arrayField(step, 'toolCalls');
  if (calls === undefined || calls.length === 0) {
    arrayField(step, 'toolResults');
    arrayField(step, 'content');
    return;
  }
  const { results, errors } = toolObservations(step);
  for (const item of calls) {
    const call = asRecord(item, 'tool call');
    const toolName = requiredString(call, 'toolName');
    const toolCallId = requiredString(call, 'toolCallId');
    const failed = own(call, 'invalid') === true || errors.has(toolCallId);
    spans.push({
      name: `execute_tool ${toolName}`,
      spanId: `${prefix}-${spans.length.toString(36)}`,
      parentSpanId,
      attributes: toolAttributes(
        call,
        toolName,
        toolCallId,
        failed,
        own(call, 'error') ?? errors.get(toolCallId),
        results.get(toolCallId),
      ),
      status: failed ? 'error' : 'ok',
    });
  }
}

function toolObservations(step: object): {
  results: Map<string, unknown>;
  errors: Map<string, unknown>;
} {
  const results = new Map<string, unknown>();
  for (const item of arrayField(step, 'toolResults') ?? []) {
    const result = asRecord(item, 'tool result');
    results.set(requiredString(result, 'toolCallId'), own(result, 'output'));
  }
  const errors = new Map<string, unknown>();
  for (const item of arrayField(step, 'content') ?? []) {
    const part = asRecord(item, 'content part');
    const toolCallId = own(part, 'toolCallId');
    if (typeof toolCallId !== 'string') continue;
    const type = own(part, 'type');
    const invalid = own(part, 'invalid') === true;
    const error = own(part, 'error');
    if (type === 'tool-error' || (type === 'tool-call' && (invalid || error !== undefined))) {
      errors.set(toolCallId, error);
    }
  }
  return { results, errors };
}

function toolAttributes(
  call: object,
  toolName: string,
  toolCallId: string,
  failed: boolean,
  error: unknown,
  output: unknown,
): SpanAttributes {
  const attributes: Record<string, Json> = {
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.tool.name': toolName,
    'gen_ai.tool.call.id': toolCallId,
  };
  const input = own(call, 'input');
  if (input !== undefined) attributes['gen_ai.tool.call.arguments'] = input as Json;
  if (failed) {
    const type = errorType(error);
    if (type !== undefined) attributes['error.type'] = type;
  } else if (output !== undefined) {
    attributes['gen_ai.tool.call.result'] = output as Json;
  }
  return attributes;
}

/** v6 repeats earlier `response.messages` by reference. v7 sends only the new step. */
function freshMessages(
  messages: unknown,
  previous: readonly unknown[] | undefined,
): readonly unknown[] {
  if (!Array.isArray(messages)) throw bad('response.messages', 'an array', messages);
  if (
    previous !== undefined &&
    messages.length >= previous.length &&
    previous.every((message, index) => message === messages[index])
  ) {
    return messages.slice(previous.length);
  }
  return messages;
}

function assistantMessages(messages: readonly unknown[] | undefined): ResponseMessage[] {
  if (messages === undefined) return [];
  const assistant: ResponseMessage[] = [];
  for (const item of messages) {
    const message = asRecord(item, 'response message');
    const role = requiredString(message, 'role');
    if (role === 'assistant') assistant.push({ role, content: own(message, 'content') });
  }
  return assistant;
}

function finishReason(reason: string): string {
  if (reason === 'tool-calls') return 'tool_call';
  if (reason === 'content-filter') return 'content_filter';
  return reason;
}

function errorType(error: unknown): string | undefined {
  let current: object | null = typeof error === 'object' && error !== null ? error : null;
  while (current !== null) {
    if (Object.hasOwn(current, 'name')) {
      const name = Reflect.get(current, 'name') as unknown;
      return typeof name === 'string' && name !== '' ? name : undefined;
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

function messageParts(content: unknown): Json[] {
  if (content === undefined) return [];
  if (typeof content === 'string') return [{ type: 'text', content }];
  if (Array.isArray(content)) return content.map(messagePart);
  return [messagePart(content)];
}

/** Keep unknown JSON-compatible provider parts intact instead of discarding them. */
function messagePart(value: unknown): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value as Json;
  const type = own(value, 'type');
  const text = own(value, 'text');
  const toolName = own(value, 'toolName');
  const toolCallId = own(value, 'toolCallId');
  const input = own(value, 'input');
  const output = own(value, 'output');
  if (type === 'text' && typeof text === 'string') return { type: 'text', content: text };
  if (type === 'tool-call' && typeof toolName === 'string') {
    return {
      type: 'tool_call',
      ...(typeof toolCallId === 'string' && { id: toolCallId }),
      name: toolName,
      ...(input !== undefined && { arguments: input as Json }),
    };
  }
  if (type === 'tool-result' && output !== undefined) {
    return {
      type: 'tool_call_response',
      ...(typeof toolCallId === 'string' && { id: toolCallId }),
      response: output as Json,
    };
  }
  return value as Json;
}

function finish(spans: Span[]): Span[] {
  try {
    return [...validateSpans(spans)];
  } catch (error) {
    const message = misuseMessage(error);
    if (message === undefined) throw error;
    throw misuse(new TypeError(message.replace(/^ctx\.span: /, 'spansOf: ')));
  }
}

function misuseMessage(error: unknown): string | undefined {
  if (!isMisuse(error) || typeof error !== 'object' || error === null) return undefined;
  if (!Object.hasOwn(error, 'message')) return undefined;
  const message = Reflect.get(error, 'message') as unknown;
  return typeof message === 'string' ? message : undefined;
}

function asRecord(value: unknown, label: string): object {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw bad(label, 'an object', value);
  return value;
}

function recordField(record: object, key: string): object | undefined {
  const value = own(record, key);
  if (value === undefined) return undefined;
  return asRecord(value, key);
}

function arrayField(record: object, key: string): readonly unknown[] | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = Reflect.get(record, key) as unknown;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw bad(key, 'an array', value);
  return value;
}

function stringField(record: object, label: string): string | undefined {
  const key = label.slice(label.lastIndexOf('.') + 1);
  if (!Object.hasOwn(record, key)) return undefined;
  const value = Reflect.get(record, key) as unknown;
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw bad(label, 'a string', value);
  return value;
}

function numberField(record: object, label: string): number | undefined {
  const key = label.slice(label.lastIndexOf('.') + 1);
  if (!Object.hasOwn(record, key)) return undefined;
  const value = Reflect.get(record, key) as unknown;
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw bad(label, 'a finite number', value);
  return value;
}

function requiredString(record: object, key: string): string {
  const value = own(record, key);
  if (typeof value !== 'string') throw bad(key, 'a string', value);
  return value;
}

function own(record: object, key: string): unknown {
  return Object.hasOwn(record, key) ? (Reflect.get(record, key) as unknown) : undefined;
}

function bad(field: string, expected: string, value: unknown): TypeError {
  return misuse(
    new TypeError(`spansOf: ${field} must be ${expected}, got ${describeValue(value)}`),
  );
}
