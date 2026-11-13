import { readFileSync } from 'node:fs';
import { createTestSuite } from '@trialkit/core/adapter';
import { describe, expect, it } from 'vitest';
import {
  type Conversation,
  conversationCompletenessV1,
  conversationGoalAccuracyV1,
  conversationText,
  rubricJudge,
} from '../src/index.js';
import { fakeModel } from './helpers.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/conversations.json', import.meta.url), 'utf8'),
) as {
  valid: { why: string; conversation: Conversation; text: string }[];
  invalid: { why: string; error: string; conversation: Conversation }[];
};

describe('conversation evidence contract', () => {
  it.each(fixture.valid)('$why', ({ conversation, text }) => {
    expect(conversationText(conversation)).toBe(text);
  });
  it.each(fixture.invalid)('refuses $why', ({ conversation, error }) => {
    let refused: unknown;
    try {
      conversationText(conversation);
    } catch (thrown) {
      refused = thrown;
    }
    expect(refused).toBeInstanceOf(TypeError);
    expect((refused as TypeError).message).toBe(error);
  });
  it('refuses unknown fields and non-JSON call arguments', () => {
    const user = { id: 'same', role: 'user', content: 'Hi' } as const;
    const assistant: Conversation['turns'][number] = {
      id: 'a',
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'same', name: 'go', arguments: null }],
    };
    expect(conversationText({ turns: [user, assistant] })).toContain('"id":"same"');
    const unknownField = { ...assistant, extra: 'secret' };
    expect(() => conversationText({ turns: [user, unknownField] })).toThrow();
    expect(() =>
      conversationText({
        turns: [
          user,
          { ...assistant, toolCalls: [{ id: 'c', name: 'go', arguments: Number.NaN }] },
        ],
      }),
    ).toThrow();
  });
  it.each([undefined, new Date(0), { nested: undefined }])(
    'rejects values that canonical JSON would silently transform',
    (argument) => {
      const conversation: Conversation = {
        turns: [
          { id: 'u', role: 'user', content: 'Go' },
          {
            id: 'a',
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c', name: 'go', arguments: argument }],
          },
        ],
      };
      expect(() => conversationText(conversation)).toThrow();
    },
  );
});

it.each([conversationCompletenessV1, conversationGoalAccuracyV1])(
  'scores the completed transcript from a test-form run with $id',
  async (template) => {
    const seed: Conversation = { turns: [{ id: 'u', role: 'user', content: 'Tell me the time.' }] };
    const model = fakeModel([{ json: { reason: 'Answered.', pass: true } }]);
    const judge = rubricJudge({
      model,
      rubric: 'Assess closure.',
      template,
      output: (result: { conversation: Conversation }) => conversationText(result.conversation),
    });
    const suite = createTestSuite(
      'conversation-form',
      {
        task: async (input: { conversation: Conversation }) => ({
          conversation: {
            turns: [
              ...input.conversation.turns,
              { id: 'a', role: 'assistant' as const, content: 'Noon.' },
            ],
          },
        }),
      },
      (evalIt) =>
        evalIt('complete', async ({ run, score }) => {
          const result = await run({ conversation: seed });
          await score(judge, result);
        }),
    );
    const test = suite.tests[0];
    if (test === undefined) throw new Error('Missing test');
    expect(await test.run()).toMatchObject({ status: 'pass' });
    await suite.close();
    expect(model.userPrompt()).toContain('"content":"Tell me the time."');
    expect(model.userPrompt()).toContain('"content":"Noon."');
  },
);

it('reports invalid conversation JSON as misuse before a model call', async () => {
  const seed: Conversation = { turns: [{ id: 'u', role: 'user', content: 'Look up a time.' }] };
  const model = fakeModel([]);
  const judge = rubricJudge({
    model,
    rubric: 'Assess closure.',
    template: conversationCompletenessV1,
    output: (result: { conversation: Conversation }) => conversationText(result.conversation),
  });
  const suite = createTestSuite(
    'invalid-conversation-form',
    {
      task: async (input: { conversation: Conversation }) => ({
        conversation: {
          turns: [
            ...input.conversation.turns,
            {
              id: 'a',
              role: 'assistant' as const,
              content: '',
              toolCalls: [{ id: 'c', name: 'find', arguments: Number.NaN }],
            },
          ],
        },
      }),
    },
    (evalIt) =>
      evalIt('invalid', async ({ run, score }) => {
        await score(judge, await run({ conversation: seed }));
      }),
  );
  const test = suite.tests[0];
  if (test === undefined) throw new Error('Missing test');
  const report = await test.run();
  expect(report.status).toBe('fail');
  if (report.status !== 'fail') throw new Error('Expected a failed report');
  expect(report.error.message).toContain('1 error');
  expect(model.requests).toEqual([]);
  await suite.close();
});
