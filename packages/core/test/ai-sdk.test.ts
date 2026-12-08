import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { spansOfAiSdk as spansOf } from '../src/ai-sdk.js';
import { isMisuse } from '../src/errors.js';
import { modelCallsOf, toolCallsOf } from '../src/index.js';
import { validateSpans } from '../src/spans.js';
import { describeValue } from '../src/util.js';

const STEPS = [
  {
    model: { provider: 'openai.responses', modelId: 'gpt-5' },
    response: {
      modelId: 'gpt-5-2026',
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking <order>.' },
            {
              type: 'tool-call',
              toolCallId: 'provider-call-a',
              toolName: 'lookup',
              input: { id: 42 },
            },
            { type: 'custom.provider', payload: { keep: ['this'] } },
          ],
        },
        {
          role: 'tool',
          content: [{ type: 'tool-result', toolCallId: 'provider-call-a', output: 42 }],
        },
      ],
    },
    usage: { inputTokens: 13, outputTokens: 2 },
    finishReason: 'tool-calls',
    toolCalls: [
      { toolName: 'lookup', toolCallId: 'provider-call-a', input: { id: 42 } },
      { toolName: 'ship', toolCallId: 'provider-call-b', input: { id: 9 } },
      { toolName: 'missing', toolCallId: 'provider-call-c' },
    ],
    toolResults: [
      { toolCallId: 'provider-call-b', output: ['ready'] },
      { toolCallId: 'provider-call-a', output: { status: 'sent' } },
    ],
    content: [{ type: 'text', text: 'Checking <order>.' }],
  },
  {
    model: { provider: 'provider.without-known-mapping', modelId: 'custom-1' },
    response: { messages: [{ role: 'assistant', content: 'Done.' }] },
    finishReason: 'content-filter',
    toolCalls: [
      { toolName: 'broken', toolCallId: 'provider-call-d', input: 'bad' },
      {
        toolName: 'invalid',
        toolCallId: 'provider-call-e',
        invalid: true,
        error: { name: 'InvalidCall' },
      },
      { toolName: 'content-invalid', toolCallId: 'provider-call-f' },
    ],
    toolResults: [{ toolCallId: 'provider-call-d', output: 'must not be a successful result' }],
    content: [
      { type: 'tool-error', toolCallId: 'provider-call-d', error: { name: 'ToolFailed' } },
      {
        type: 'tool-call',
        toolCallId: 'provider-call-f',
        invalid: true,
        error: { name: 'BadInput' },
      },
    ],
  },
] as const;

describe('spansOf', () => {
  it('refuses the tool call after the limit before it reads that call', async () => {
    let reads = 0;
    // The chat span and 999 tool spans fill the limit; the 1000th call would be span 1001.
    const toolCalls = Array.from({ length: 1000 }, (_, index) => ({
      get toolName() {
        reads++;
        return 'lookup';
      },
      toolCallId: `call-${index}`,
    }));

    await expect(spansOf({ steps: [{ toolCalls }] })).rejects.toThrow(
      'spansOfAiSdk: spans length must be at most 1000, got 1001',
    );
    expect(reads).toBe(999);
  });

  it('refuses the step after the limit before it reads that step', async () => {
    let reads = 0;
    const steps = Array.from({ length: 1001 }, () => ({
      get finishReason() {
        reads++;
        return 'stop';
      },
    }));

    await expect(spansOf({ steps })).rejects.toThrow(
      'spansOfAiSdk: spans length must be at most 1000, got 1001',
    );
    expect(reads).toBe(1000);
  });

  it('converts generateText steps to validated model and ordered tool operations', async () => {
    const spans = await spansOf({ steps: STEPS });
    expect(validateSpans(spans)).toEqual(spans);
    expect(spans.map(({ name, parentSpanId }) => [name, parentSpanId])).toEqual([
      ['chat gpt-5', undefined],
      ['execute_tool lookup', spans[0]?.spanId],
      ['execute_tool ship', spans[0]?.spanId],
      ['execute_tool missing', spans[0]?.spanId],
      ['chat custom-1', undefined],
      ['execute_tool broken', spans[4]?.spanId],
      ['execute_tool invalid', spans[4]?.spanId],
      ['execute_tool content-invalid', spans[4]?.spanId],
    ]);
    expect(spans[0]?.attributes).toEqual({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
      'gen_ai.request.model': 'gpt-5',
      'gen_ai.response.model': 'gpt-5-2026',
      'gen_ai.usage.input_tokens': 13,
      'gen_ai.usage.output_tokens': 2,
      'gen_ai.response.finish_reasons': ['tool_call'],
      'gen_ai.output.messages': [
        {
          role: 'assistant',
          parts: [
            { type: 'text', content: 'Checking <order>.' },
            { type: 'tool_call', id: 'provider-call-a', name: 'lookup', arguments: { id: 42 } },
            { type: 'custom.provider', payload: { keep: ['this'] } },
          ],
        },
      ],
    });
    expect(spans[4]?.attributes).toEqual({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'provider.without-known-mapping',
      'gen_ai.response.finish_reasons': ['content_filter'],
      'gen_ai.request.model': 'custom-1',
      'gen_ai.output.messages': [
        { role: 'assistant', parts: [{ type: 'text', content: 'Done.' }] },
      ],
    });
    expect(toolCallsOf(spans)).toEqual([
      {
        name: 'lookup',
        arguments: { id: 42 },
        hasArguments: true,
        result: { status: 'sent' },
        hasResult: true,
        spanId: spans[1]?.spanId,
        index: 1,
      },
      {
        name: 'ship',
        arguments: { id: 9 },
        hasArguments: true,
        result: ['ready'],
        hasResult: true,
        spanId: spans[2]?.spanId,
        index: 2,
      },
      {
        name: 'missing',
        arguments: null,
        hasArguments: false,
        result: null,
        hasResult: false,
        spanId: spans[3]?.spanId,
        index: 3,
      },
      {
        name: 'broken',
        arguments: 'bad',
        hasArguments: true,
        result: null,
        hasResult: false,
        spanId: spans[5]?.spanId,
        index: 5,
        error: true,
      },
      {
        name: 'invalid',
        arguments: null,
        hasArguments: false,
        result: null,
        hasResult: false,
        spanId: spans[6]?.spanId,
        index: 6,
        error: true,
      },
      {
        name: 'content-invalid',
        arguments: null,
        hasArguments: false,
        result: null,
        hasResult: false,
        spanId: spans[7]?.spanId,
        index: 7,
        error: true,
      },
    ]);
    expect(modelCallsOf(spans)).toEqual([
      { name: 'chat gpt-5', model: 'gpt-5', spanId: spans[0]?.spanId, index: 0 },
      { name: 'chat custom-1', model: 'custom-1', spanId: spans[4]?.spanId, index: 4 },
    ]);
    expect(spans[5]?.attributes['error.type']).toBe('ToolFailed');
    expect(spans[6]?.attributes['error.type']).toBe('InvalidCall');
    expect(spans[7]?.attributes['error.type']).toBe('BadInput');
    expect(
      spans.every((span) => !(Object.hasOwn(span, 'start') || Object.hasOwn(span, 'end'))),
    ).toBe(true);
    expect(new Set(spans.map((span) => span.spanId)).size).toBe(spans.length);
    expect(
      spans.every((span) => span.spanId.length <= 64 && !span.spanId.startsWith('provider-call')),
    ).toBe(true);
    const another = await spansOf({ steps: STEPS });
    expect(new Set([...spans, ...another].map((span) => span.spanId)).size).toBe(spans.length * 2);
  });

  it('awaits streamText PromiseLike steps and converts JSON-compatible tool result parts', async () => {
    const pending =
      Promise.withResolvers<
        readonly {
          response: {
            messages: {
              role: string;
              content: { type: string; toolCallId: string; output: string }[];
            }[];
          };
          toolCalls: { toolName: string; toolCallId: string }[];
        }[]
      >();
    const result = spansOf({ steps: pending.promise });
    pending.resolve([
      {
        response: {
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'tool-result', toolCallId: 'id', output: 'done' }],
            },
          ],
        },
        toolCalls: [{ toolName: 'tool', toolCallId: 'id' }],
      },
    ]);
    const spans = await result;
    expect(validateSpans(spans)).toEqual(spans);
    expect(spans[0]?.attributes).toEqual({
      'gen_ai.operation.name': 'chat',
      'gen_ai.output.messages': [
        { role: 'assistant', parts: [{ type: 'tool_call_response', id: 'id', response: 'done' }] },
      ],
    });
    expect(toolCallsOf(spans)).toEqual([
      {
        name: 'tool',
        arguments: null,
        hasArguments: false,
        result: null,
        hasResult: false,
        spanId: spans[1]?.spanId,
        index: 1,
      },
    ]);
  });

  it('keeps only the new v6 messages and preserves a shorter later message array', async () => {
    const first = { role: 'assistant', content: 'one' };
    const aside = { role: 'user', content: 'not model output' };
    const second = { role: 'assistant', content: 'two' };
    const firstStep = {
      functionId: undefined,
      metadata: undefined,
      request: { messages: [{ role: 'user', content: 'partial history' }] },
      response: { messages: [first, aside] },
    };
    const spans = await spansOf({
      steps: [
        firstStep,
        {
          functionId: undefined,
          metadata: undefined,
          model: { provider: 'anthropic.messages', modelId: 'claude' },
          response: { messages: [first, aside, second] },
        },
        {
          functionId: undefined,
          metadata: undefined,
          model: { provider: 'openai.chat', modelId: 'gpt-5' },
          response: { messages: [{ role: 'assistant', content: 'one' }] },
        },
      ],
    });
    expect(spans.map((span) => span.attributes['gen_ai.output.messages'])).toEqual([
      [{ role: 'assistant', parts: [{ type: 'text', content: 'one' }] }],
      [{ role: 'assistant', parts: [{ type: 'text', content: 'two' }] }],
      [{ role: 'assistant', parts: [{ type: 'text', content: 'one' }] }],
    ]);
    expect(spans[1]?.attributes['gen_ai.provider.name']).toBe('anthropic');
    expect(spans[2]?.attributes['gen_ai.provider.name']).toBe('openai');
    for (const span of spans) expect(span.attributes).not.toHaveProperty('gen_ai.input.messages');
  });

  it('does not repeat v6 history when a step adds no messages', async () => {
    const a = { role: 'assistant', content: 'a' };
    const b = { role: 'assistant', content: 'b' };
    const c = { role: 'assistant', content: 'c' };
    const marker = { functionId: undefined, metadata: undefined };
    const spans = await spansOf({
      steps: [
        { ...marker, response: { messages: [a] } },
        { ...marker, response: { messages: structuredClone([a, b]) } },
        { ...marker, response: { messages: structuredClone([a, b]) } },
        { ...marker, response: { messages: structuredClone([a, b, c]) } },
      ],
    });
    expect(spans.map((span) => span.attributes['gen_ai.output.messages'])).toEqual([
      [{ role: 'assistant', parts: [{ type: 'text', content: 'a' }] }],
      [{ role: 'assistant', parts: [{ type: 'text', content: 'b' }] }],
      undefined,
      [{ role: 'assistant', parts: [{ type: 'text', content: 'c' }] }],
    ]);
  });

  it('only removes a v6 prefix when it covers all earlier messages', async () => {
    const a = { role: 'assistant', content: 'a' };
    const b = { role: 'assistant', content: 'b' };
    const c = { role: 'assistant', content: 'c' };
    const marker = { functionId: undefined, metadata: undefined };
    const spans = await spansOf({
      steps: [
        { ...marker, response: { messages: [a] } },
        { ...marker, response: { messages: [b] } },
        { ...marker, response: { messages: [structuredClone(b), c] } },
      ],
    });
    expect(spans.map((span) => span.attributes['gen_ai.output.messages'])).toEqual([
      [{ role: 'assistant', parts: [{ type: 'text', content: 'a' }] }],
      [{ role: 'assistant', parts: [{ type: 'text', content: 'b' }] }],
      [
        { role: 'assistant', parts: [{ type: 'text', content: 'b' }] },
        { role: 'assistant', parts: [{ type: 'text', content: 'c' }] },
      ],
    ]);
  });

  it('retains two identical consecutive v7 step messages', async () => {
    const messages = [{ role: 'assistant', content: 'same' }];
    const spans = await spansOf({
      steps: [{ response: { messages } }, { response: { messages: structuredClone(messages) } }],
    });
    expect(spans.map((span) => span.attributes['gen_ai.output.messages'])).toEqual([
      [{ role: 'assistant', parts: [{ type: 'text', content: 'same' }] }],
      [{ role: 'assistant', parts: [{ type: 'text', content: 'same' }] }],
    ]);
  });

  it('keeps a growing step-local array even when it starts with an earlier message', async () => {
    const first = { role: 'assistant', content: 'one' };
    const second = { role: 'assistant', content: 'two' };
    const third = { role: 'assistant', content: 'three' };
    const spans = await spansOf({
      steps: [
        { response: { messages: [first] } },
        { response: { messages: [structuredClone(first), second] } },
        { response: { messages: [structuredClone(second), third] } },
      ],
    });
    expect(spans.map((span) => span.attributes['gen_ai.output.messages'])).toEqual([
      [{ role: 'assistant', parts: [{ type: 'text', content: 'one' }] }],
      [
        { role: 'assistant', parts: [{ type: 'text', content: 'one' }] },
        { role: 'assistant', parts: [{ type: 'text', content: 'two' }] },
      ],
      [
        { role: 'assistant', parts: [{ type: 'text', content: 'two' }] },
        { role: 'assistant', parts: [{ type: 'text', content: 'three' }] },
      ],
    ]);
  });

  it('classifies a cyclic message as misuse even when comparing a cumulative prefix', async () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const message = { role: 'assistant', content: circular };
    await expect(
      spansOf({
        steps: [
          { functionId: undefined, metadata: undefined, response: { messages: [message] } },
          {
            functionId: undefined,
            metadata: undefined,
            response: { messages: [message, { role: 'assistant', content: 'next' }] },
          },
        ],
      }),
    ).rejects.toSatisfy(isMisuse);
  });

  it('keeps one provider part that was not wrapped in an array', async () => {
    const spans = await spansOf({
      steps: [
        {
          response: {
            messages: [
              { role: 'assistant', content: { type: 'custom.part', payload: { keep: true } } },
            ],
          },
        },
      ],
    });
    expect(spans[0]?.attributes['gen_ai.output.messages']).toEqual([
      { role: 'assistant', parts: [{ type: 'custom.part', payload: { keep: true } }] },
    ]);
  });

  it('reads a null-prototype step and an error from another realm', async () => {
    const error = runInNewContext('new TypeError("no")') as { name: string };
    expect(error instanceof TypeError).toBe(false);
    const model = Object.assign(Object.create(null) as object, {
      provider: 'google.generative-ai',
      modelId: 'gemini',
    });
    const message = Object.assign(Object.create(null) as object, {
      role: 'assistant',
      content: 'hi',
    });
    const response = Object.assign(Object.create(null) as object, { messages: [message] });
    const call = Object.assign(Object.create(null) as object, {
      toolName: 'lookup',
      toolCallId: 'id',
      invalid: true,
      error,
    });
    const step = Object.assign(Object.create(null) as object, {
      model,
      response,
      finishReason: 'stop',
      toolCalls: [call],
    });
    const spans = await spansOf({ steps: [step] });
    expect(spans[0]?.attributes['gen_ai.provider.name']).toBe('google');
    expect(spans[0]?.attributes['gen_ai.response.finish_reasons']).toEqual(['stop']);
    expect(spans[1]?.attributes['error.type']).toBe('TypeError');
    expect(spans[1]?.status).toBe('error');
  });

  it.each(['offline', Object.create(null), Symbol('offline')])(
    'classifies rejected PromiseLike steps as misuse: %s',
    async (reason: unknown) => {
      const steps = Promise.reject(reason);
      steps.catch(() => undefined);
      await expect(misuseOf(spansOf({ steps } as never))).resolves.toBe(
        `spansOfAiSdk: steps rejected, got ${describeValue(reason)}`,
      );
    },
  );

  it.each([
    [null, 'spansOfAiSdk: result must be an object, got null'],
    [{ steps: null }, 'spansOfAiSdk: steps must be an array, got null'],
    [{ steps: [null] }, 'spansOfAiSdk: step must be an object, got null'],
    [
      { steps: [{ response: { messages: 1 } }] },
      'spansOfAiSdk: response.messages must be an array, got 1',
    ],
    [{ steps: [{ model: { modelId: 1 } }] }, 'spansOfAiSdk: model.modelId must be a string, got 1'],
    [
      { steps: [{ usage: { inputTokens: Number.POSITIVE_INFINITY } }] },
      'spansOfAiSdk: usage.inputTokens must be a finite number, got Infinity',
    ],
    [
      { steps: [{ toolCalls: [{ toolName: 7, toolCallId: 'id' }] }] },
      'spansOfAiSdk: toolName must be a string, got 7',
    ],
    [
      { steps: [{ toolCalls: [{ toolName: 't', toolCallId: null }] }] },
      'spansOfAiSdk: toolCallId must be a string, got null',
    ],
  ])('rejects malformed AI SDK result %j for its specific reason', async (value, reason) => {
    await expect(misuseOf(spansOf(value as never))).resolves.toBe(reason);
  });

  it('keeps absent models and ignores results without a matching call', async () => {
    const spans = await spansOf({
      steps: [
        { toolResults: [{ toolCallId: 'orphan', output: 'ignored' }] },
        {
          model: { provider: 'constructor' },
          toolCalls: [{ toolCallId: '__proto__', toolName: 'lookup' }],
          toolResults: [{ toolCallId: 'other', output: 'ignored' }],
        },
      ],
    });
    expect(modelCallsOf(spans).map(({ name, model }) => ({ name, model }))).toEqual([
      { name: 'chat', model: null },
      { name: 'chat', model: null },
    ]);
    expect(spans[1]?.attributes['gen_ai.provider.name']).toBe('constructor');
    expect(toolCallsOf(spans)[0]?.result).toBeNull();
  });

  it('rejects deeply nested input without recursive overflow', async () => {
    let input: unknown = null;
    for (let index = 0; index < 10_000; index++) input = { child: input };
    await expect(
      misuseOf(spansOf({ steps: [{ toolCalls: [{ toolName: 't', toolCallId: 'id', input }] }] })),
    ).resolves.toBe('spansOfAiSdk: attributes exceed 500 JSON levels, got 501');
  });

  it('rejects a missing steps list, a toolCalls value that is not an array, and a cycle', async () => {
    await expect(misuseOf(spansOf({} as never))).resolves.toBe(
      'spansOfAiSdk: steps must be an array, got undefined',
    );
    await expect(
      misuseOf(spansOf({ steps: [{ toolCalls: { length: 1 } }] } as never)),
    ).resolves.toBe('spansOfAiSdk: toolCalls must be an array, got {"length":1}');
    const circular: { self?: unknown } = {};
    circular.self = circular;
    await expect(
      misuseOf(
        spansOf({
          steps: [{ toolCalls: [{ toolName: 't', toolCallId: 'id', input: circular }] }],
        } as never),
      ),
    ).resolves.toBe(
      'spansOfAiSdk: attributes["gen_ai.tool.call.arguments"]["self"] must be a JSON value, got [object Object]',
    );
    const result: { steps?: unknown } = {};
    result.steps = result;
    await expect(misuseOf(spansOf(result as never))).resolves.toBe(
      'spansOfAiSdk: steps must be an array, got [object Object]',
    );
  });
});

async function misuseOf(pending: Promise<unknown>): Promise<string> {
  try {
    await pending;
  } catch (error) {
    expect(isMisuse(error)).toBe(true);
    expect(error).toBeInstanceOf(TypeError);
    return error instanceof Error ? error.message : '';
  }
  throw new Error('expected spansOf to throw');
}
