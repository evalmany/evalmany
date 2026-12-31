// The tests of the adapter, shared by all AI SDK majors. A test file gives the suite a mock language
// model from `ai/test`, and the adapter calls the `generateText` of the `ai` that the file loads.
import { isInfrastructureError, type ModelMessage } from '@evalmany/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AiSdkLanguageModel, aiSdkModel } from '../src/ai-sdk.js';

/** What a mock model's `doGenerate` returns. Language model specs 3 and 4 have this shape. */
export interface MockResult {
  content: { type: 'text'; text: string }[];
  finishReason: { unified: 'stop' | 'length' | 'content-filter'; raw: string | undefined };
  usage: {
    inputTokens: TokenCounts<'total' | 'noCache' | 'cacheRead' | 'cacheWrite'>;
    outputTokens: TokenCounts<'total' | 'text' | 'reasoning'>;
  };
  warnings: [];
  response?: { modelId?: string };
}

type TokenCounts<K extends string> = Record<K, number | undefined>;

/** The options that the AI SDK gave to the model, as far as the tests look at them. */
export interface MockCall {
  prompt: unknown;
  maxOutputTokens?: number | undefined;
  temperature?: number | undefined;
  responseFormat?: { type: string; schema?: unknown; name?: string | undefined } | undefined;
  abortSignal?: AbortSignal | undefined;
}

export interface MockHandle {
  model: AiSdkLanguageModel;
  calls: readonly MockCall[];
}

/** Makes a mock language model whose `doGenerate` runs `generate`. Its `modelId` is `mock-model`. */
export type MockFactory = (
  generate: (call: MockCall) => MockResult | Promise<MockResult>,
) => MockHandle;

export function textResult(text: string, overrides: Partial<MockResult> = {}): MockResult {
  return {
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 11, noCache: 11, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 7, text: 7, reasoning: undefined },
    },
    warnings: [],
    response: { modelId: 'mock-response-model' },
    ...overrides,
  };
}

export const messages: ModelMessage[] = [
  { role: 'system', content: 'Grade the answer.' },
  { role: 'user', content: 'Is 2 + 2 equal to 4?' },
];

const verdictSchema = {
  name: 'verdict',
  schema: {
    type: 'object',
    properties: { pass: { type: 'boolean' }, reason: { type: 'string' } },
    required: ['pass', 'reason'],
    additionalProperties: false,
  },
};

/** The one call that a test expects the model to get. */
function onlyCall(calls: readonly MockCall[]): MockCall {
  const [first] = calls;
  if (calls.length !== 1 || !first) throw new Error(`expected 1 call, got ${calls.length}`);
  return first;
}

export function describeAiSdkModel(title: string, mock: MockFactory): void {
  describe(title, () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('sends the messages in order, with the temperature and the token limit', async () => {
      const { model, calls } = mock(() => textResult('ok'));
      const conversation: ModelMessage[] = [
        { role: 'system', content: 'Grade the answer.' },
        { role: 'user', content: 'Is 2 + 2 equal to 4?' },
        { role: 'assistant', content: 'Yes.' },
        { role: 'user', content: 'Explain.' },
      ];

      await aiSdkModel({ model, id: 'test:mock' }).generate({
        messages: conversation,
        temperature: 0.2,
        maxOutputTokens: 300,
      });

      const call = onlyCall(calls);
      // `toEqual`: the SDK adds `providerOptions: undefined` to each message.
      expect(call.prompt).toEqual([
        { role: 'system', content: 'Grade the answer.' },
        { role: 'user', content: [{ type: 'text', text: 'Is 2 + 2 equal to 4?' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Yes.' }] },
        { role: 'user', content: [{ type: 'text', text: 'Explain.' }] },
      ]);
      expect(call.temperature).toBe(0.2);
      expect(call.maxOutputTokens).toBe(300);
    });

    it('sets temperature and the token limit only when the request has them', async () => {
      const { model, calls } = mock(() => textResult('ok'));

      await aiSdkModel({ model, id: 'test:mock' }).generate({ messages, temperature: 0 });

      const call = onlyCall(calls);
      expect(call.temperature).toBe(0);
      expect(call.maxOutputTokens).toBeUndefined();
      expect(call.abortSignal).toBeUndefined();
    });

    it('accepts a system message in the messages, with no warning', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { model } = mock(() => textResult('ok'));

      const reply = await aiSdkModel({ model, id: 'test:mock' }).generate({ messages });

      expect(reply.text).toBe('ok');
      expect(warn).not.toHaveBeenCalled();
    });

    it('returns the text, the model that answered and the token usage', async () => {
      const { model, calls } = mock(() => textResult('The answer is yes.'));

      const reply = await aiSdkModel({ model, id: 'test:mock' }).generate({ messages });

      expect(reply).toStrictEqual({
        text: 'The answer is yes.',
        model: 'mock-response-model',
        usage: { inputTokens: 11, outputTokens: 7 },
      });
      expect(onlyCall(calls).responseFormat?.type).not.toBe('json');
    });

    it('retains cached and reasoning tokens from SDK usage', async () => {
      const { model } = mock(() =>
        textResult('ok', {
          usage: {
            inputTokens: { total: 120, noCache: 10, cacheRead: 110, cacheWrite: undefined },
            outputTokens: { total: 30, text: 5, reasoning: 25 },
          },
        }),
      );
      const reply = await aiSdkModel({ model }).generate({ messages });
      expect(reply.usage).toEqual({
        inputTokens: 120,
        outputTokens: 30,
        cachedInputTokens: 110,
        reasoningTokens: 25,
      });
    });

    it.each([Infinity, NaN])(
      'drops invalid token count %s and keeps valid output',
      async (invalid) => {
        const { model } = mock(() =>
          textResult('ok', {
            usage: {
              inputTokens: {
                total: invalid,
                noCache: invalid,
                cacheRead: -1,
                cacheWrite: undefined,
              },
              outputTokens: { total: 7, text: 7, reasoning: 1.5 },
            },
          }),
        );
        const reply = await aiSdkModel({ model }).generate({ messages });
        expect(reply.usage).toEqual({ outputTokens: 7 });
      },
    );

    it('names the model of the request when the provider reports none', async () => {
      const { model } = mock(() => {
        const { response: _response, ...result } = textResult('ok');
        return result;
      });

      const reply = await aiSdkModel({ model, id: 'test:mock' }).generate({ messages });

      expect(reply.model).toBe('mock-model');
    });

    it('uses the requested model when the provider reports an empty id', async () => {
      const { model } = mock(() => textResult('ok', { response: { modelId: '' } }));
      const reply = await aiSdkModel({ model, id: 'test:mock' }).generate({ messages });
      expect(reply.model).toBe('mock-model');
    });

    it('leaves usage out when the provider reports no token counts', async () => {
      const { model } = mock(() =>
        textResult('ok', {
          usage: {
            inputTokens: {
              total: undefined,
              noCache: undefined,
              cacheRead: undefined,
              cacheWrite: undefined,
            },
            outputTokens: { total: undefined, text: undefined, reasoning: undefined },
          },
        }),
      );

      const reply = await aiSdkModel({ model, id: 'test:mock' }).generate({ messages });

      expect(reply).not.toHaveProperty('usage');
    });

    it('asks for structured output and returns the parsed JSON next to the text', async () => {
      const text = '{"pass":true,"reason":"2 + 2 is 4"}';
      const { model, calls } = mock(() => textResult(text));

      const reply = await aiSdkModel({ model, id: 'test:mock' }).generate({
        messages,
        jsonSchema: verdictSchema,
      });

      expect(onlyCall(calls).responseFormat).toStrictEqual({
        type: 'json',
        schema: verdictSchema.schema,
        name: 'verdict',
      });
      expect(reply).toStrictEqual({
        text,
        json: { pass: true, reason: '2 + 2 is 4' },
        model: 'mock-response-model',
        usage: { inputTokens: 11, outputTokens: 7 },
      });
    });

    it('keeps the text, the model and the usage when the structured reply is not JSON', async () => {
      const { model } = mock(() => textResult('Verdict: pass'));

      const reply = await aiSdkModel({ model, id: 'test:mock' }).generate({
        messages,
        jsonSchema: verdictSchema,
      });

      expect(reply).toStrictEqual({
        text: 'Verdict: pass',
        model: 'mock-response-model',
        usage: { inputTokens: 11, outputTokens: 7 },
      });
    });

    it('keeps the raw text of a reply that the SDK could not parse', async () => {
      const text = '```json\n{"pass":true}\n```';
      const { model } = mock(() => textResult(text));

      const reply = await aiSdkModel({ model, id: 'test:mock' }).generate({
        messages,
        jsonSchema: verdictSchema,
      });

      expect(reply.text).toBe(text);
      expect(reply).not.toHaveProperty('json');
    });

    it.each(['length', 'content-filter'] as const)(
      'rejects a %s finish even with partial text',
      async (reason) => {
        const { model } = mock(() =>
          textResult('partial', { finishReason: { unified: reason, raw: `provider-${reason}` } }),
        );
        for (const jsonSchema of [undefined, verdictSchema]) {
          const error = await aiSdkModel({ model, id: 'test:mock' })
            .generate({ messages, ...(jsonSchema && { jsonSchema }) })
            .catch((cause: unknown) => cause);
          expect(isInfrastructureError(error)).toBe(true);
          expect((error as Error).message).toContain(reason);
          expect((error as Error).message).toContain(`provider-${reason}`);
        }
      },
    );

    it('rejects an empty finished reply', async () => {
      const { model } = mock(() => textResult('  '));
      await expect(aiSdkModel({ model, id: 'test:mock' }).generate({ messages })).rejects.toThrow(
        'the reply has no text content',
      );
    });

    it('does not ask for structured output unless the request has a JSON schema', async () => {
      const { model, calls } = mock(() => textResult('{"pass":true}'));

      const reply = await aiSdkModel({ model, id: 'test:mock' }).generate({ messages });

      expect(onlyCall(calls).responseFormat?.type).not.toBe('json');
      expect(reply).not.toHaveProperty('json');
    });

    it('gives the abort signal to the model', async () => {
      const { model, calls } = mock(() => textResult('ok'));
      const controller = new AbortController();

      await aiSdkModel({ model, id: 'test:mock' }).generate({ messages }, controller.signal);

      const { abortSignal } = onlyCall(calls);
      expect(abortSignal).toBe(controller.signal);
      controller.abort();
      expect(abortSignal?.aborted).toBe(true);
    });

    // The adapter does not wrap the error: core sorts it by its structure. The `APICallError` of the
    // AI SDK has a `statusCode`, as this error has.
    it('lets an error of the model through, so that the trial ends in error', async () => {
      const failure = Object.assign(new Error('provider is down'), { statusCode: 503 });
      const { model } = mock(() => Promise.reject(failure));

      await expect(aiSdkModel({ model, id: 'test:mock' }).generate({ messages })).rejects.toBe(
        failure,
      );
      await expect(
        aiSdkModel({ model, id: 'test:mock' }).generate({ messages, jsonSchema: verdictSchema }),
      ).rejects.toBe(failure);
      expect(isInfrastructureError(failure)).toBe(true);
    });

    it('has the id that the options give', () => {
      const { model } = mock(() => textResult('ok'));

      expect(aiSdkModel({ model, id: 'anthropic:claude-haiku-5.5' }).id).toBe(
        'anthropic:claude-haiku-5.5',
      );
    });

    it('has an id of the form <provider>:<model id> when the options give none', () => {
      const { model } = mock(() => textResult('ok'));

      expect(aiSdkModel({ model }).id).toMatch(/^[^:.]+:mock-model$/);
    });
  });
}
