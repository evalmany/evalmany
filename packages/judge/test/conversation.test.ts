import { readFileSync } from 'node:fs';
import { createTestSuite } from '@trialkit/core/adapter';
import { describe, expect, it } from 'vitest';
import { readConversation } from '../src/conversation.js';
import * as api from '../src/index.js';
import { type Conversation, metricJudge, retrievalTurns } from '../src/index.js';
import { completenessV1, goalAccuracyV1, knowledgeRetentionV1 } from '../src/metrics.js';
import {
  aCase,
  fakeContext,
  fakeModel,
  looseMetricJudge,
  rejection,
  verdictText,
} from './helpers.js';

// spec/fixtures/conversations.json pins what a conversation is, and the text that a judge shows for
// it. The Python judge reads the same file. The messages of a metric judge about a conversation
// are in spec/fixtures/metric-evidence.json.
const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/conversations.json', import.meta.url), 'utf8'),
) as {
  valid: { why: string; conversation: Conversation; text: string }[];
  invalid: { why: string; reason: string; conversation: unknown }[];
};

describe('a conversation', () => {
  it.each(fixture.valid)('accepts: $why', ({ conversation, text }) => {
    expect(readConversation(conversation)).toMatchObject({ text });
  });

  it('uses the public value of a redacted conversation field once', () => {
    let reads = 0;
    const user = { id: 'u', role: 'user', content: 'Go' } as const;
    const assistant = new Proxy(
      { id: 'a', role: 'assistant', content: 'private record' },
      {
        get(turn, key, receiver) {
          if (key === 'content') return ++reads === 1 ? '[redacted]' : 'later value';
          return Reflect.get(turn, key, receiver);
        },
      },
    );
    const read = readConversation({ turns: [user, assistant] });
    expect(read).toMatchObject({
      turns: [user, { id: 'a', role: 'assistant', content: '[redacted]' }],
      text: expect.stringContaining('"content":"[redacted]"'),
    });
    expect(reads).toBe(1);
  });

  it.each([
    { id: 'projection', content: 5, rule: 'turn content must be a string' },
    { id: 'metric', content: 5, rule: 'turn content must be a string' },
    { id: 'no retrieval', content: '[redacted]', rule: 'with retrievedContexts' },
    { id: 'unreadable', content: undefined, rule: 'cannot read conversation field "content"' },
  ])('uses only snapshot data in a refusal: $id', async ({ id, content, rule }) => {
    let reads = 0;
    const assistant = new Proxy(
      { id: 'a', role: 'assistant' as const, content: 'private record' },
      {
        get(turn, key, receiver) {
          if (key !== 'content' || ++reads !== 1) return Reflect.get(turn, key, receiver);
          if (content === undefined) throw new Error('private record');
          return content;
        },
      },
    );
    const conversation: Conversation = {
      turns: [{ id: 'u', role: 'user', content: 'Go' }, assistant],
    };
    const model = fakeModel([]);
    const rejected = async () =>
      id === 'metric'
        ? looseMetricJudge(knowledgeRetentionV1, { model }).score({
            evalCase: aCase('c', 'input'),
            output: { conversation },
            ctx: fakeContext(),
          })
        : retrievalTurns(conversation);
    const error = await rejection(rejected());
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).not.toContain('private record');
    expect(error.message).toContain(rule);
    if (content === undefined) expect(error.message).not.toContain(', got ');
    else expect(error.message).toContain(`"content":${JSON.stringify(content)}`);
    expect(reads).toBe(1);
    expect(model.requests).toEqual([]);
  });

  it.each(fixture.invalid)('refuses: $why', ({ conversation, reason }) => {
    expect(readConversation(conversation)).toEqual({ reason });
  });

  it('refuses a field that a turn does not have', () => {
    const user = { id: 'u', role: 'user', content: 'Hi' } as const;
    const assistant: Conversation['turns'][number] = { id: 'a', role: 'assistant', content: 'Yes' };
    expect(readConversation({ turns: [user, { ...assistant, extra: 'secret' }] })).toEqual({
      reason: 'turn has unknown fields',
    });
  });

  it('refuses arguments that canonical JSON cannot write, with its own reason', () => {
    const conversationOf = (argument: unknown): Conversation => ({
      turns: [
        { id: 'u', role: 'user', content: 'Go' },
        {
          id: 'a',
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c', name: 'go', arguments: argument }],
        },
      ],
    });
    expect(readConversation(conversationOf(Number.NaN))).toEqual({
      reason: 'NaN is not valid JSON',
    });
    expect(readConversation(conversationOf('\ud83d'))).toEqual({
      reason: 'a string has a lone surrogate',
    });
  });

  it.each([undefined, new Date(0), { nested: undefined }])(
    'is refused for call arguments that canonical JSON would silently transform: %s',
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
      expect(readConversation(conversation)).toEqual({ reason: 'values must be JSON' });
    },
  );

  it('keeps its renderer and its reader internal: they are not exports of the package', () => {
    const exported = Object.keys(api);
    expect(exported).not.toContain('conversationText');
    expect(exported).not.toContain('readConversation');
  });
});

describe('a conversation metric in a test-form run', () => {
  it.each([completenessV1, goalAccuracyV1])(
    'scores the completed transcript with $template.id',
    async (metric) => {
      const seed: Conversation = {
        turns: [{ id: 'u', role: 'user', content: 'Tell me the time.' }],
      };
      const model = fakeModel([verdictText(true, 'Answered.')]);
      const judge = metricJudge(metric, { model });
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

  it('ends the trial in error before a model call for a conversation that is not valid', async () => {
    const seed: Conversation = { turns: [{ id: 'u', role: 'user', content: 'Look up a time.' }] };
    const model = fakeModel([]);
    const judge = metricJudge(completenessV1, { model });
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
});

describe('the target of a conversation metric', () => {
  const conversation: Conversation = {
    turns: [
      { id: 'u1', role: 'user', content: 'My badge color is amber.' },
      { id: 'a1', role: 'assistant', content: 'Noted.' },
      { id: 'u2', role: 'user', content: 'Which badge should I bring? FUTURE_PRIVATE' },
      { id: 'a2', role: 'assistant', content: 'Your blue badge.' },
    ],
  };
  const grade = async (evidence: object) => {
    const model = fakeModel([verdictText(true)]);
    await looseMetricJudge(knowledgeRetentionV1, { model }).score({
      evalCase: aCase('c', 'input'),
      output: evidence,
      ctx: fakeContext(),
    });
    return model.userPrompt();
  };

  it('ends the conversation at the target turn: no later turn reaches the model', async () => {
    const user = await grade({ conversation, target: 'a1' });
    expect(user).toContain('"id":"a1","number":2,"role":"assistant"');
    expect(user).not.toContain('FUTURE_PRIVATE');
    expect(user).not.toContain('"id":"a2"');
    expect(user).toContain('<target>\n"a1"\n</target>');
  });

  it('shows every turn without a target, and null as the target', async () => {
    for (const evidence of [{ conversation }, { conversation, target: null }]) {
      const user = await grade(evidence);
      expect(user).toContain('"id":"a2","number":4,"role":"assistant"');
      expect(user).toContain('<target>\nnull\n</target>');
    }
  });

  it('checks the whole conversation, also the turns after the target', async () => {
    const later: Conversation = {
      turns: [
        ...conversation.turns,
        { id: 'a2', role: 'assistant', content: 'A turn ID that repeats.' },
      ],
    };
    const model = fakeModel([verdictText(true)]);
    const judge = metricJudge(knowledgeRetentionV1, { model });
    await expect(
      judge.score({
        evalCase: aCase('c', 'input'),
        output: { conversation: later, target: 'a1' },
        ctx: fakeContext(),
      }),
    ).rejects.toThrow('turn ids must be unique');
    expect(model.requests).toEqual([]);
  });
});
