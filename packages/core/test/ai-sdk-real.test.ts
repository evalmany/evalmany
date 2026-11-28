import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { spansOfAiSdk } from '../src/ai-sdk.js';
import { defineEval, runEval, type Scorer, toolCallsOf } from '../src/index.js';

const forbidsDeleteOrder: Scorer<unknown, unknown, unknown> = {
  name: 'forbid-delete-order',
  version: '1',
  score: ({ spans }) => ({
    value: 0,
    pass: toolCallsOf(spans ?? []).every(({ name }) => name !== 'deleteOrder'),
  }),
};

// Resolve both majors from judge's devDependencies: the dependency-free core does not install them.
const sdkRequire = createRequire(new URL('../../judge/package.json', import.meta.url));
const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function partsStream(parts: unknown[]): ReadableStream<unknown> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

describe.each(['ai6', 'ai'])('spansOfAiSdk with %s', (packageName) => {
  it.each(['generateText', 'streamText'])(
    'records real %s tool calls and new messages',
    async (method) => {
      const ai = await import(pathToFileURL(sdkRequire.resolve(packageName)).href);
      const { MockLanguageModelV3 } = await import(
        pathToFileURL(sdkRequire.resolve(`${packageName}/test`)).href
      );
      const tools = {
        deleteOrder: ai.tool({
          inputSchema: ai.jsonSchema({
            type: 'object',
            properties: { id: { type: 'number' } },
            required: ['id'],
            additionalProperties: false,
          }),
          execute: async ({ id }: { id: number }) => ({ deleted: id }),
        }),
      };
      let calls = 0;
      const model = new MockLanguageModelV3({
        provider: 'openai.chat',
        modelId: 'mock',
        doGenerate: async () => {
          calls++;
          return calls < 3
            ? {
                content: [
                  {
                    type: 'tool-call',
                    toolCallId: `c${calls}`,
                    toolName: 'deleteOrder',
                    input: JSON.stringify({ id: calls }),
                  },
                ],
                finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                usage,
                warnings: [],
              }
            : {
                content: [{ type: 'text', text: 'done' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage,
                warnings: [],
              };
        },
        doStream: async () => {
          calls++;
          const content =
            calls < 3
              ? [
                  {
                    type: 'tool-call',
                    toolCallId: `c${calls}`,
                    toolName: 'deleteOrder',
                    input: JSON.stringify({ id: calls }),
                  },
                ]
              : [
                  { type: 'text-start', id: 't' },
                  { type: 'text-delta', id: 't', delta: 'done' },
                  { type: 'text-end', id: 't' },
                ];
          return {
            stream: partsStream([
              { type: 'stream-start', warnings: [] },
              ...content,
              {
                type: 'finish',
                finishReason:
                  calls < 3
                    ? { unified: 'tool-calls', raw: 'tool_calls' }
                    : { unified: 'stop', raw: 'stop' },
                usage,
              },
            ]),
          };
        },
      });
      const options = {
        model,
        tools,
        prompt: 'hi',
        stopWhen: ai.isStepCount ? ai.isStepCount(5) : ai.stepCountIs(5),
      };
      const result =
        method === 'generateText' ? await ai.generateText(options) : ai.streamText(options);
      if (method === 'streamText') await result.consumeStream();
      const steps = await result.steps;
      expect(steps.flatMap((step: { toolCalls: unknown[] }) => step.toolCalls)).toHaveLength(2);

      const spans = await spansOfAiSdk(result);
      const toolCalls = toolCallsOf(spans);
      expect(
        toolCalls.map(({ name, arguments: args, result: output }) => [name, args, output]),
      ).toEqual([
        ['deleteOrder', { id: 1 }, { deleted: 1 }],
        ['deleteOrder', { id: 2 }, { deleted: 2 }],
      ]);
      expect(
        spans
          .filter((span) => span.name.startsWith('chat'))
          .map((span) => (span.attributes['gen_ai.output.messages'] as unknown[]).length),
      ).toEqual([1, 1, 1]);
      const evaluated = await runEval(
        defineEval({
          name: 'agent tool policy',
          dataset: { cases: [{ id: 'agent', input: 'hi' }] },
          task: async (_input, ctx) => {
            for (const span of await spansOfAiSdk(result)) ctx.span(span);
            return 'done';
          },
          scorers: [forbidsDeleteOrder],
        }),
      );
      expect(evaluated.cases[0]?.outcome).toBe('fail');
      expect(evaluated.cases[0]?.trials[0]?.scores[0]).toMatchObject({ pass: false, value: 0 });
      expect('responseMessages' in result).toBe(packageName === 'ai');
      expect('functionId' in steps[0] && 'metadata' in steps[0]).toBe(packageName === 'ai6');
      if (packageName === 'ai') {
        // Simulate a step-local response whose prefix matches an earlier step. The result and
        // messages are SDK objects; this shape cannot be distinguished by comparing the text.
        const first = steps[0].response.messages;
        steps[1].response.messages.unshift(...structuredClone(first));
        const repeated = await spansOfAiSdk(result);
        expect(
          repeated
            .filter((span) => span.name.startsWith('chat'))
            .map((span) => (span.attributes['gen_ai.output.messages'] as unknown[]).length),
        ).toEqual([1, 2, 1]);
      }
    },
    // The eval has a 120 s trial limit; imports and stream setup get another 120 s.
    120_000 + 120_000,
  );
});

describe('spansOfAiSdk with an ai6 deferred tool', () => {
  it.each(['generateText', 'streamText'])(
    'does not repeat history when a real %s step adds no messages',
    async (method) => {
      const ai = await import(pathToFileURL(sdkRequire.resolve('ai6')).href);
      const { MockLanguageModelV3 } = await import(
        pathToFileURL(sdkRequire.resolve('ai6/test')).href
      );
      const tools = {
        deferred: {
          type: 'provider',
          id: 'mock.deferred',
          args: {},
          supportsDeferredResults: true,
          inputSchema: ai.jsonSchema({
            type: 'object',
            properties: {},
            additionalProperties: false,
          }),
        },
      };
      const toolCall = {
        type: 'tool-call',
        toolCallId: 'deferred',
        toolName: 'deferred',
        input: '{}',
        providerExecuted: true,
      };
      let calls = 0;
      const model = new MockLanguageModelV3({
        modelId: 'mock',
        doGenerate: async () => {
          const content: unknown[] = [];
          calls++;
          if (calls === 1) content.push(toolCall);
          if (calls === 3) content.push({ type: 'text', text: 'done' });
          return {
            content,
            finishReason: { unified: 'stop', raw: 'stop' },
            usage,
            warnings: [],
          };
        },
        doStream: async () => {
          calls++;
          const content: unknown[] = [];
          if (calls === 1) content.push(toolCall);
          if (calls === 3) {
            content.push(
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'done' },
              { type: 'text-end', id: 't' },
            );
          }
          return {
            stream: partsStream([
              { type: 'stream-start', warnings: [] },
              ...content,
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage },
            ]),
          };
        },
      });
      const options = { model, tools, prompt: 'hi', stopWhen: ai.stepCountIs(3) };
      const result =
        method === 'generateText' ? await ai.generateText(options) : ai.streamText(options);
      if (method === 'streamText') await result.consumeStream();
      const steps = await result.steps;
      expect(steps).toHaveLength(3);
      expect(steps[0].response.messages).toHaveLength(1);
      expect(steps[1].response.messages).toEqual(steps[0].response.messages);
      expect(steps[2].response.messages).toHaveLength(2);

      const spans = (await spansOfAiSdk(result)).filter((span) => span.name.startsWith('chat'));
      expect(spans[1]?.attributes).not.toHaveProperty('gen_ai.output.messages');
      expect(spans[2]?.attributes['gen_ai.output.messages']).toEqual([
        { role: 'assistant', parts: [{ type: 'text', content: 'done' }] },
      ]);
    },
    // SDK imports and stream completion have a 180 s hang guard.
    180_000,
  );
});
